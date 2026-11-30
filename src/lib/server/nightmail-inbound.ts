import type { R2Bucket } from '@cloudflare/workers-types';
import { getAttachmentForUser, insertAttachmentBytes, listAttachments, readAttachmentBytes, type InboundFile } from './attachments';
import { scheduleInboundClassification } from './classify';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_EMAIL } from './constants';
import { recordUnroutedEmail, resolveInboundRecipients } from './domains';
import { parseEmailAddress } from './email-address';
import { stripHtml } from './html';
import { inboundAttachmentMetadata, type WebhookOutcome } from './inbound';
import { insertEmail } from './mail-store';
import { NightmailError, type NightmailClient, type NightmailInboundMessage } from './nightmail';
import type { PushNotificationEnv } from './push-notifications';
import { sha256Hex } from './send-attempts';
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
const maxAttachmentAttempts = 3;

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
	const recipients = await recipientsFor(message, delivery, client);
	if (!recipients.length) throw new Error('Nightmail did not report a recipient');
	const sender = { name: message.from?.name?.trim() || null, address: parseEmailAddress(message.from?.address ?? '') };
	const from = sender.address;
	const subject = message.subject?.trim() || '(no subject)';
	const bodyText = message.text ?? null;
	const bodyHtml = message.html ?? null;
	const body = bodyText ?? (bodyHtml ? stripHtml(bodyHtml) : null);
	const destinations = await resolveInboundRecipients(env.DB, recipients, 'nightmail');
	const owned = destinations.filter((destination) => destination.kind === 'owned');
	if (!owned.length && destinations.every((destination) => destination.kind === 'send_only')) {
		// Acknowledged so Nightmail stops retrying; nothing is stored.
		return { handled: true, note: `Dropped ${delivery.id}: send-only domain` };
	}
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

	const downloads = new Map<string, Promise<InboundFile | null>>();
	let retryAttachments = false;
	for (const { route, address, domainId, revision } of owned) {
		const key = JSON.stringify(['nightmail', delivery.id, address]);
		const storedDelivery = () => env.DB.prepare('SELECT id, user_id, inbound_completed_at FROM emails WHERE inbound_delivery_key = ?')
			.bind(key).first<{ id: string; user_id: string; inbound_completed_at: string | null }>();
		const existing = await storedDelivery();
		if (existing?.inbound_completed_at) continue;
		if (!route) {
			const recorded = await recordUnroutedEmail(env.DB, {
				providerId: key, from, to: address, subject, domainId, routingRevision: revision,
				reason: 'No matching address and no catch-all for this domain'
			});
			if (recorded) scheduleTelegramNotification(env, { from, to: address, subject, body, unrouted: true });
			continue;
		}
		const emailId = existing?.id ?? await insertEmail(env.DB, {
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
		const saved = emailId ? existing ?? { id: emailId, user_id: route.userId, inbound_completed_at: null } : await storedDelivery();
		if (!saved || saved.inbound_completed_at) continue;

		const telegramEnabled = Boolean(env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_CHAT_ID?.trim());
		const stored: StoredAttachment[] = [];
		let retryRecipient = false;
		for (const part of (message.attachments ?? []).slice(0, MAX_ATTACHMENTS_PER_EMAIL)) {
			if (part.size > MAX_ATTACHMENT_BYTES) continue;
			const id = await sha256Hex(JSON.stringify([saved.id, part.id]));
			if (await env.DB.prepare('SELECT 1 FROM email_attachments WHERE id = ?').bind(id).first()) {
				if (telegramEnabled) {
					try {
						const attachment = await getAttachmentForUser(env.DB, saved.user_id, saved.id, id);
						if (attachment) stored.push({ filename: attachment.filename, sizeBytes: attachment.size_bytes,
							contentType: attachment.content_type, bytes: await readAttachmentBytes(env.ATTACHMENTS, attachment) ?? undefined });
					} catch (error) {
						console.error('Failed to reload stored Nightmail attachment for Telegram', saved.id, error);
					}
				}
				continue;
			}
			try {
				let download = downloads.get(part.id);
				if (!download) {
					download = readNightmailFile(client, message.id, part);
					downloads.set(part.id, download);
				}
				const file = await download;
				if (!file) continue;
				await insertAttachmentBytes(env.DB, env.ATTACHMENTS, saved.id, file, id);
				stored.push({ filename: file.filename, sizeBytes: file.bytes.byteLength, contentType: file.type, bytes: file.bytes });
			} catch (error) {
				console.error('Failed to process inbound Nightmail attachment', delivery.id, part.id, error);
				if (!(error instanceof NightmailError) || error.status >= 500 || [408, 429].includes(error.status)) retryRecipient = true;
			}
		}
		if (retryRecipient) {
			const attempt = await env.DB.prepare(`UPDATE emails SET inbound_attachment_attempts = inbound_attachment_attempts + 1
				WHERE id = ? AND inbound_completed_at IS NULL RETURNING inbound_attachment_attempts`).bind(saved.id).first<number>('inbound_attachment_attempts');
			if (attempt == null) continue;
			if (attempt < maxAttachmentAttempts) {
				retryAttachments = true;
				continue;
			}
		}
		const attachmentNames = (await listAttachments(env.DB, saved.id)).map((part) => part.filename);
		const completed = await env.DB.prepare("UPDATE emails SET inbound_completed_at = datetime('now') WHERE id = ? AND inbound_completed_at IS NULL").bind(saved.id).run();
		if (!completed.meta.changes) continue;
		scheduleInboundClassification(env, {
			emailId: saved.id,
			userId: saved.user_id,
			from,
			fromName: sender.name,
			to: route.address,
			subject,
			bodyText,
			attachmentNames,
			telegram: { from: sender.name ? `${sender.name} <${from}>` : from, to: route.address, subject, body, attachments: stored }
		});
	}
	if (retryAttachments) throw new Error('Nightmail attachment processing needs a retry');
	return { handled: true, note: `Processed ${delivery.id} for ${owned.length} owned recipient(s)` };
}

async function recipientsFor(message: NightmailInboundMessage, delivery: NightmailDelivery, client: NightmailClient): Promise<string[]> {
	if (delivery.addressId) {
		const addressed = message.addresses?.find((entry) => entry.id === delivery.addressId)?.address;
		if (addressed) return [addressed];
		if (!delivery.recipient) {
			const target = await client.getInboundAddress(delivery.addressId);
			return target.id === delivery.addressId && target.address ? [target.address] : [];
		}
	}
	if (delivery.recipient) return [delivery.recipient];
	const addresses = message.addresses?.map((entry) => entry.address) ?? [];
	return addresses.length ? addresses : message.envelopeTo ?? [];
}

async function readNightmailFile(client: NightmailClient, messageId: string, part: NonNullable<NightmailInboundMessage['attachments']>[number]): Promise<InboundFile | null> {
	const bytes = await client.downloadAttachment(messageId, part.id);
	if (!bytes.byteLength || bytes.byteLength > MAX_ATTACHMENT_BYTES) return null;
	return {
		filename: part.filename || 'attachment',
		type: part.contentType || 'application/octet-stream',
		bytes,
		...inboundAttachmentMetadata({ disposition: part.disposition, contentId: part.contentId })
	};
}
