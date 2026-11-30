import type { R2Bucket } from '@cloudflare/workers-types';
import { insertAttachmentBytes, type InboundFile } from './attachments';
import { scheduleInboundClassification } from './classify';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_EMAIL } from './constants';
import { recordUnroutedEmail, resolveInboundRecipients } from './domains';
import { parseEmailAddress } from './email-address';
import { stripHtml } from './html';
import { inboundAttachmentMetadata, type WebhookOutcome } from './inbound';
import { hasInboundDelivery, insertEmail } from './mail-store';
import type { NightmailClient, NightmailInboundMessage } from './nightmail';
import type { PushNotificationEnv } from './push-notifications';
import { formatReferences, normalizeMessageId } from './send-mail';
import { scheduleTelegramNotification, type StoredAttachment, type TelegramNotificationEnv } from './telegram-notify';

/** Nightmail's thin `nightmail` event, or the `inbound` format's email.received body. */
export type NightmailWebhookEvent = {
	type?: string;
	messageId?: unknown;
	addressId?: unknown;
	data?: { messageId?: unknown } | null;
	message?: { id?: unknown } | null;
	event?: string;
	email?: { id?: unknown; recipient?: unknown } | null;
};

export type NightmailDelivery = { id: string; addressId: string | null; recipient: string | null };

type NightmailInboundEnv = PushNotificationEnv & TelegramNotificationEnv & { ATTACHMENTS: R2Bucket; TYPESAFE_API_KEY?: string };

const nightmailId = (value: unknown) => typeof value === 'string' && /^[\w-]{1,120}$/.test(value) ? value : null;

export const receivedEvents = ['message.received', 'email.received'];

export function nightmailDelivery(event: NightmailWebhookEvent): NightmailDelivery | null {
	const id = event.email ? nightmailId(event.email.id) :
		nightmailId(event.messageId) ?? nightmailId(event.data?.messageId) ?? nightmailId(event.message?.id);
	const recipient = event.email?.recipient;
	return id ? { id, addressId: nightmailId(event.addressId), recipient: typeof recipient === 'string' ? recipient : null } : null;
}

export async function handleNightmailInbound(
	delivery: NightmailDelivery,
	env: NightmailInboundEnv,
	client: NightmailClient
): Promise<WebhookOutcome> {
	const message = await client.getInboundMessage(delivery.id);
	const recipients = recipientsFor(message, delivery);
	if (!recipients.length) throw new Error('Nightmail did not report a recipient');
	const sender = { name: message.from?.name?.trim() || null, address: parseEmailAddress(message.from?.address ?? '') };
	const from = sender.address;
	const subject = message.subject?.trim() || '(no subject)';
	const bodyText = message.text ?? null;
	const bodyHtml = message.html ?? null;
	const body = bodyText ?? (bodyHtml ? stripHtml(bodyHtml) : null);
	const destinations = await resolveInboundRecipients(env.DB, recipients, 'nightmail');
	const owned = destinations.filter((destination) => destination.kind === 'owned');
	if (!owned.length && destinations.some((destination) => destination.kind === 'wrong_provider')) {
		throw new Error('No recipient is configured to receive through Nightmail');
	}

	if (!owned.length) {
		const recorded = await recordUnroutedEmail(env.DB, {
			providerId: delivery.id, from, to: recipients.join(', '), subject,
			reason: 'No matching address and no catch-all for this domain'
		});
		if (recorded) scheduleTelegramNotification(env, { from, to: recipients.join(', '), subject, body, unrouted: true });
		return { handled: true, note: recorded ? `Stored ${delivery.id} as unrouted` : `Already unrouted ${delivery.id}` };
	}

	let files: Promise<InboundFile[]> | undefined;
	for (const { route, address, domainId, revision } of owned) {
		const key = JSON.stringify(['nightmail', delivery.id, address]);
		if (await hasInboundDelivery(env.DB, key)) continue;
		if (!route) {
			const recorded = await recordUnroutedEmail(env.DB, {
				providerId: key, from, to: address, subject, domainId, routingRevision: revision,
				reason: 'No matching address and no catch-all for this domain'
			});
			if (recorded) scheduleTelegramNotification(env, { from, to: address, subject, body, unrouted: true });
			continue;
		}
		const emailId = await insertEmail(env.DB, {
			userId: route.userId,
			direction: 'inbound',
			from,
			fromName: sender.name,
			to: route.address,
			cc: message.cc?.map((entry) => entry.address).join(', ') || null,
			subject,
			bodyText,
			bodyHtml,
			messageId: normalizeMessageId(message.messageId),
			inReplyTo: normalizeMessageId(message.inReplyTo),
			references: formatReferences(message.references?.join(' ')) ?? null,
			domainId: route.domainId,
			addressId: route.addressId,
			providerId: delivery.id,
			transport: 'nightmail',
			inboundDelivery: { key, revision }
		});
		if (!emailId) continue;

		const stored: StoredAttachment[] = [];
		for (const file of await (files ??= readNightmailFiles(client, message))) {
			try {
				await insertAttachmentBytes(env.DB, env.ATTACHMENTS, emailId, file);
				stored.push({ filename: file.filename, sizeBytes: file.bytes.byteLength, contentType: file.type, bytes: file.bytes });
			} catch (error) {
				console.error('Failed to store inbound Nightmail attachment', delivery.id, error);
			}
		}
		scheduleInboundClassification(env, {
			emailId,
			userId: route.userId,
			from,
			fromName: sender.name,
			to: route.address,
			subject,
			bodyText,
			attachmentNames: stored.map((attachment) => attachment.filename),
			telegram: { from: sender.name ? `${sender.name} <${from}>` : from, to: route.address, subject, body, attachments: stored }
		});
	}
	return { handled: true, note: `Processed ${delivery.id} for ${owned.length} owned recipient(s)` };
}

function recipientsFor(message: NightmailInboundMessage, delivery: NightmailDelivery): string[] {
	const addressed = delivery.addressId && message.addresses?.find((entry) => entry.id === delivery.addressId)?.address;
	if (addressed) return [addressed];
	if (delivery.recipient) return [delivery.recipient];
	const addresses = message.addresses?.map((entry) => entry.address) ?? [];
	return addresses.length ? addresses : message.envelopeTo ?? [];
}

/** One bad attachment must not cost the message, so failures are skipped. */
async function readNightmailFiles(client: NightmailClient, message: NightmailInboundMessage): Promise<InboundFile[]> {
	const files: InboundFile[] = [];
	for (const attachment of (message.attachments ?? []).slice(0, MAX_ATTACHMENTS_PER_EMAIL)) {
		if (attachment.size > MAX_ATTACHMENT_BYTES) continue;
		try {
			const bytes = await client.downloadAttachment(message.id, attachment.id);
			if (!bytes.byteLength || bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;
			files.push({
				filename: attachment.filename || 'attachment',
				type: attachment.contentType || 'application/octet-stream',
				bytes,
				...inboundAttachmentMetadata({ disposition: attachment.disposition, contentId: attachment.contentId })
			});
		} catch (error) {
			console.error('Failed to download inbound Nightmail attachment', message.id, attachment.id, error);
		}
	}
	return files;
}
