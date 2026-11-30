import type { R2Bucket } from '@cloudflare/workers-types';
import type { EmailProviderKind } from '$lib/types';
import PostalMime, { type Address, type Attachment } from 'postal-mime';
import { insertAttachmentBytes, type InboundFile } from './attachments';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_EMAIL } from './constants';
import { recordUnroutedEmail, resolveInboundRecipients } from './domains';
import { parseEmailAddress } from './email-address';
import { stripHtml } from './html';
import { inboundAttachmentMetadata } from './inbound';
import { emailExistsByProviderId, hasInboundDelivery, insertEmail } from './mail-store';
import type { PushNotificationEnv } from './push-notifications';
import { scheduleInboundClassification } from './classify';
import { normalizeMessageId } from './send-mail';
import {
	scheduleTelegramNotification,
	type StoredAttachment,
	type TelegramNotificationEnv
} from './telegram-notify';

export type CloudflareInboundMessage = {
	readonly from: string;
	readonly to: string;
	readonly headers: Headers;
	readonly raw: ReadableStream<Uint8Array>;
	setReject(reason: string): void;
};

export type CloudflareInboundEnv = PushNotificationEnv &
	TelegramNotificationEnv & {
		ATTACHMENTS: R2Bucket;
		TYPESAFE_API_KEY?: string;
		legacyProvider?: EmailProviderKind | null;
	};

/**
 * Email Routing delivers the full MIME on `message.raw`. Parse once, then reuse
 * the same mailbox routing and D1/R2 store as the Resend webhook path.
 */
export async function handleCloudflareInbound(
	message: CloudflareInboundMessage,
	env: CloudflareInboundEnv
): Promise<void> {
	const envelopeTo = parseEmailAddress(message.to);
	const [destination] = await resolveInboundRecipients(env.DB, [envelopeTo], 'cloudflare', env.legacyProvider);
	if (destination?.kind === 'send_only') {
		message.setReject('This domain does not accept mail');
		return;
	}
	if (destination?.kind !== 'owned') {
		message.setReject('This recipient is not configured for Cloudflare on this Worker');
		return;
	}
	const raw = await new Response(message.raw).arrayBuffer();
	const parsed = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });

	const sender = firstMailboxIdentity(parsed.from);
	const from = inboundSender(sender?.address, message.from);
	const subject = parsed.subject?.trim() || message.headers.get('subject')?.trim() || '(no subject)';
	const messageId =
		normalizeMessageId(parsed.messageId ?? message.headers.get('message-id')) ?? null;
	const inReplyTo =
		normalizeMessageId(parsed.inReplyTo ?? message.headers.get('in-reply-to')) ?? null;
	const references = parsed.references ?? message.headers.get('references') ?? null;
	const providerId = await inboundProviderId({
		messageId,
		from,
		to: envelopeTo,
		date: parsed.date ?? message.headers.get('date')
	});

	const identity = messageId ?? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', raw)), (byte) => byte.toString(16).padStart(2, '0')).join('');
	const key = JSON.stringify(['cloudflare', identity, envelopeTo]);
	if (await hasInboundDelivery(env.DB, key) || await emailExistsByProviderId(env.DB, providerId, envelopeTo)) {
		return;
	}

	const { route } = destination;

	if (!route) {
		const recorded = await recordUnroutedEmail(env.DB, {
			providerId: key,
			from,
			to: envelopeTo,
			subject,
			domainId: destination.domainId,
			routingRevision: destination.revision,
			reason: 'No matching address and no catch-all for this domain'
		});
		if (recorded) {
			scheduleTelegramNotification(env, {
				from,
				to: envelopeTo,
				subject,
				body: parsed.text ?? (parsed.html ? stripHtml(parsed.html) : null),
				unrouted: true
			});
		}
		return;
	}

	const emailId = await insertEmail(env.DB, {
		userId: route.userId,
		direction: 'inbound',
		from,
		fromName: sender?.name,
		to: route.address,
		cc: mailboxAddresses(parsed.cc).join(', ') || null,
		subject,
		bodyText: parsed.text ?? null,
		bodyHtml: parsed.html ?? null,
		messageId,
		inReplyTo,
		references,
		domainId: route.domainId,
		addressId: route.addressId,
		providerId,
		transport: 'cloudflare',
		inboundDelivery: { key, revision: destination.revision }
	});
	if (!emailId) return;

	const storedAttachments = await storeInboundAttachments(env, emailId, parsed.attachments);
	scheduleInboundClassification(env, {
		emailId,
		userId: route.userId,
		from,
		fromName: sender?.name,
		to: route.address,
		subject,
		bodyText: parsed.text ?? null,
		attachmentNames: storedAttachments.map((attachment) => attachment.filename),
		telegram: {
			from: sender?.name ? `${sender.name} <${from}>` : from,
			to: route.address,
			subject,
			body: parsed.text ?? (parsed.html ? stripHtml(parsed.html) : null),
			attachments: storedAttachments
		}
	});
}

/** Returns the attachments that actually made it into storage. */
export async function storeInboundAttachments(
	env: CloudflareInboundEnv,
	emailId: string,
	attachments: Attachment[]
): Promise<StoredAttachment[]> {
	const stored: StoredAttachment[] = [];

	for (const file of readCloudflareFiles(attachments)) {
		try {
			await insertAttachmentBytes(env.DB, env.ATTACHMENTS, emailId, file);
			stored.push({
				filename: file.filename, sizeBytes: file.bytes.byteLength, contentType: file.type, bytes: file.bytes
			});
		} catch (error) {
			console.error('Failed to store inbound Cloudflare attachment', error);
		}
	}

	return stored;
}

function readCloudflareFiles(attachments: Attachment[]): InboundFile[] {
	return attachments.slice(0, MAX_ATTACHMENTS_PER_EMAIL).flatMap((attachment) => {
		const bytes = attachmentBytes(attachment.content);
		if (!bytes?.byteLength || bytes.byteLength > MAX_ATTACHMENT_BYTES) return [];
		return [{
			filename: attachment.filename || 'attachment', type: attachment.mimeType || 'application/octet-stream', bytes,
			...inboundAttachmentMetadata({ disposition: attachment.disposition, contentId: attachment.contentId, related: attachment.related })
		}];
	});
}

/**
 * Who the mail is *from*, for display, replies and search.
 *
 * `message.from` is the envelope sender — SMTP `MAIL FROM` — which providers
 * routinely point at a bounce mailbox rather than the author. Cloudflare Email
 * Sending uses `bounces@cf-bounce.<domain>`, and VERP senders behave the same
 * way, so preferring the envelope attributes mail to the bounce address and
 * sends replies there. The `From:` header carries the author, so it wins; the
 * envelope is only a fallback for mail that arrives without a usable header.
 */
export function inboundSender(
	headerFrom: string | undefined,
	envelopeFrom: string | undefined
): string {
	// Choose on whether the header actually yielded an address, not on whether it
	// was present: a blank or malformed `From:` is still a truthy string, and
	// picking it on that alone would skip the fallback entirely.
	const header = parseEmailAddress(headerFrom ?? '');
	if (header.includes('@')) return header;

	const envelope = parseEmailAddress(envelopeFrom ?? '');
	return envelope || header;
}

function mailboxAddresses(value: Address | Address[] | undefined): string[] {
	if (!value) return [];
	const list = Array.isArray(value) ? value : [value];
	const addresses: string[] = [];

	for (const item of list) {
		if (item.address) addresses.push(item.address);
		if (item.group) {
			for (const member of item.group) {
				if (member.address) addresses.push(member.address);
			}
		}
	}

	return addresses;
}

function firstMailboxIdentity(
	value: Address | Address[] | undefined
): { name: string | null; address: string } | null {
	if (!value) return null;
	const list = Array.isArray(value) ? value : [value];

	for (const item of list) {
		if (item.address) return { name: item.name?.trim() || null, address: parseEmailAddress(item.address) };
		if (item.group) {
			for (const member of item.group) {
				if (member.address) {
					return {
						name: member.name?.trim() || null,
						address: parseEmailAddress(member.address)
					};
				}
			}
		}
	}

	return null;
}

function attachmentBytes(content: Attachment['content']): Uint8Array | null {
	if (content instanceof ArrayBuffer) return new Uint8Array(content);
	if (ArrayBuffer.isView(content)) {
		return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
	}
	if (typeof content === 'string' && content.length > 0) {
		return new TextEncoder().encode(content);
	}
	return null;
}

async function inboundProviderId(input: {
	messageId: string | null;
	from: string;
	to: string;
	date: string | null | undefined;
}): Promise<string> {
	if (input.messageId) return input.messageId;

	const material = `${input.from}\n${input.to}\n${input.date ?? ''}`;
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
	const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	return `cf-${hex.slice(0, 32)}`;
}
