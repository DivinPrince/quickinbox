import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import type { DeliveryStatus } from '$lib/types';
import { insertAttachmentBytes, type InboundFile } from './attachments';
import { scheduleInboundClassification } from './classify';
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_EMAIL, MAX_BODY_BYTES } from './constants';
import { domainOf, parseEmailAddresses, parseEmailIdentity } from './email-address';
import { recordUnroutedEmail, resolveInboundRecipients, type InboundRoute } from './domains';
import { stripHtml } from './html';
import { emailExistsByProviderId, hasInboundDelivery, insertEmail, updateEmailStatusByProviderId } from './mail-store';
import type { PushNotificationEnv } from './push-notifications';
import type { ResendClient } from './resend';
import {
	scheduleTelegramNotification,
	type StoredAttachment,
	type TelegramNotificationEnv
} from './telegram-notify';

export type ResendWebhookEvent = {
	type: string;
	created_at?: string;
	data?: Record<string, unknown>;
};

export type WebhookOutcome = {
	handled: boolean;
	note: string;
};

type InboundEnv = PushNotificationEnv &
	TelegramNotificationEnv & { ATTACHMENTS: R2Bucket; TYPESAFE_API_KEY?: string; RESEND_FORWARDING_HOST?: string };

export type InboundAttachmentMetadata = {
	disposition?: 'attachment' | 'inline';
	contentId?: string;
};

/**
 * Keep the MIME metadata that is meaningful when the attachment is sent again.
 * Unknown or absent dispositions are intentionally omitted so regular
 * attachments continue through the existing default path unchanged.
 */
export function inboundAttachmentMetadata(input: {
	disposition?: string | null;
	contentId?: string | null;
	related?: boolean;
}): InboundAttachmentMetadata {
	const contentId = input.contentId?.trim() || undefined;
	const dispositionValue = input.disposition?.trim().toLowerCase().split(';', 1)[0];
	const disposition =
		dispositionValue === 'attachment' || dispositionValue === 'inline'
			? dispositionValue
			: input.related && contentId
				? 'inline'
				: undefined;

	return {
		...(disposition ? { disposition } : {}),
		...(contentId ? { contentId } : {})
	};
}

/** Resend delivery events → the status we display on a sent message. */
const STATUS_BY_EVENT: Record<string, DeliveryStatus> = {
	'email.sent': 'sent',
	'email.delivered': 'delivered',
	'email.delivery_delayed': 'delayed',
	'email.bounced': 'bounced',
	'email.complained': 'complained',
	'email.failed': 'failed'
};

export async function handleResendWebhook(
	event: ResendWebhookEvent,
	env: InboundEnv,
	client: ResendClient
): Promise<WebhookOutcome> {
	if (event.type === 'email.received') {
		return handleInboundEmail(event, env, client);
	}

	const status = STATUS_BY_EVENT[event.type];
	if (status) {
		return handleDeliveryStatus(event, env.DB, status);
	}

	return { handled: false, note: `Ignored event type ${event.type}` };
}

async function handleDeliveryStatus(
	event: ResendWebhookEvent,
	db: D1Database,
	status: DeliveryStatus
): Promise<WebhookOutcome> {
	const providerId = readString(event.data?.email_id);
	if (!providerId) {
		return { handled: false, note: 'Delivery event without email_id' };
	}

	const detail =
		readString((event.data?.bounce as Record<string, unknown> | undefined)?.message) ??
		readString((event.data?.bounce as Record<string, unknown> | undefined)?.subType) ??
		readString(event.data?.reason) ??
		null;

	await updateEmailStatusByProviderId(db, providerId, status, detail);
	return { handled: true, note: `Marked ${providerId} as ${status}` };
}

async function handleInboundEmail(
	event: ResendWebhookEvent,
	env: InboundEnv,
	client: ResendClient
): Promise<WebhookOutcome> {
	const providerId = readString(event.data?.email_id);
	if (!providerId) throw new Error('email.received without email_id');

	// Webhooks carry metadata only — the body and attachments come from the API.
	let received = await client.getReceivedEmail(providerId, 'data_uri');

	// Inline images inflate data-URI HTML past what we store; fall back to `cid`
	// so the body stays intact and the images remain as attachments.
	if ((received.html?.length ?? 0) > MAX_BODY_BYTES) {
		received = await client.getReceivedEmail(providerId, 'cid');
	}

	const impacted = event.data?.to;
	const candidates = (value: unknown) => parseEmailAddresses(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []);
	const direct = candidates(impacted);
	const relay = env.RESEND_FORWARDING_HOST?.toLowerCase();
	const forwarded = relay?.endsWith('.resend.app') && direct.length && direct.every((recipient) => domainOf(recipient) === relay)
		? candidates(event.data?.received_for ?? received.received_for) : [];
	const recipients = forwarded.length ? forwarded : direct;
	if (!recipients.length) throw new Error('Resend did not report an impacted recipient');
	const sender = parseEmailIdentity(received.headers?.['from'] ?? received.from ?? '');
	const from = sender.address;
	const subject = received.subject?.trim() || '(no subject)';
	const destinations = await resolveInboundRecipients(env.DB, recipients, 'resend');
	const owned = destinations.filter((destination) => destination.kind === 'owned');
	if (!owned.length && destinations.every((destination) => destination.kind === 'send_only')) {
		// Acknowledged so Resend stops retrying; nothing is stored.
		return { handled: true, note: `Dropped ${providerId}: send-only domain` };
	}
	if (!owned.length && destinations.some((destination) => destination.kind === 'wrong_provider')) {
		throw new Error('No impacted recipient is configured to receive through Resend');
	}

	if (!owned.length) {
		const recorded = await recordUnroutedEmail(env.DB, {
			providerId,
			from,
			to: recipients.join(', ') || '(unknown)',
			subject,
			reason: 'No matching address and no catch-all for this domain'
		});
		if (recorded) {
			scheduleTelegramNotification(env, {
				from,
				to: recipients.join(', ') || '(unknown)',
				subject,
				body: received.text ?? (received.html ? stripHtml(received.html) : null),
				unrouted: true
			});
		}
		return {
			handled: true,
			// Resend retries on non-2xx; say plainly when a retry changed nothing.
			note: recorded ? `Stored ${providerId} as unrouted` : `Already unrouted ${providerId}`
		};
	}

	let fileRead: Promise<InboundFile[]> | undefined;
	for (const destination of owned) {
		const { route, address, domainId, revision } = destination;
		const key = JSON.stringify(['resend', providerId, address]);
		if (await hasInboundDelivery(env.DB, key) || await emailExistsByProviderId(env.DB, providerId, address)) continue;
		if (!route) {
			const recorded = await recordUnroutedEmail(env.DB, {
				providerId: key, from, to: address, subject, domainId, routingRevision: revision,
				reason: 'No matching address and no catch-all for this domain'
			});
			if (recorded) scheduleTelegramNotification(env, {
				from, to: address, subject,
				body: received.text ?? (received.html ? stripHtml(received.html) : null), unrouted: true
			});
			continue;
		}
		await deliverResendRecipient(env, received, sender, subject, providerId, route, { key, revision }, await (fileRead ??= readResendFiles(client, providerId, true)));
	}
	return { handled: true, note: `Processed ${providerId} for ${owned.length} owned recipient(s)` };
}

async function deliverResendRecipient(
	env: InboundEnv,
	received: Awaited<ReturnType<ResendClient['getReceivedEmail']>>,
	sender: ReturnType<typeof parseEmailIdentity>,
	subject: string,
	providerId: string,
	route: InboundRoute,
	inboundDelivery: { key: string; revision: number },
	files: InboundFile[]
) {
	const from = sender.address;
	const emailId = await insertEmail(env.DB, {
		userId: route.userId,
		direction: 'inbound',
		from,
		fromName: sender.name,
		to: route.address,
		cc: received.cc?.join(', ') || null,
		subject,
		bodyText: received.text,
		bodyHtml: received.html,
		messageId: received.message_id ?? null,
		inReplyTo: received.headers?.['in-reply-to'] ?? null,
		// The whole chain, not just the direct parent: a reply to something we
		// sent references a Message-ID Resend never handed back to us, but the
		// chain still carries the message that started the conversation.
		references: received.headers?.['references'] ?? null,
		domainId: route.domainId,
		addressId: route.addressId,
		providerId,
		transport: 'resend',
		inboundDelivery: { ...inboundDelivery, bucket: env.ATTACHMENTS, files }
	});
	if (!emailId) return;

	const storedAttachments = files.map((file) => ({ filename: file.filename, sizeBytes: file.bytes.byteLength, contentType: file.type, bytes: file.bytes }));
	scheduleInboundClassification(env, {
		emailId,
		userId: route.userId,
		from,
		fromName: sender.name,
		to: route.address,
		subject,
		bodyText: received.text,
		attachmentNames: storedAttachments.map((attachment) => attachment.filename),
		telegram: {
			from: sender.name ? `${sender.name} <${from}>` : from,
			to: route.address,
			subject,
			body: received.text ?? (received.html ? stripHtml(received.html) : null),
			attachments: storedAttachments
		}
	});
}

/** Returns the attachments that actually made it into storage. */
export async function storeInboundAttachments(
	env: InboundEnv,
	client: ResendClient,
	providerId: string,
	emailId: string
): Promise<StoredAttachment[]> {
	const stored: StoredAttachment[] = [];
	for (const file of await readResendFiles(client, providerId, false)) {
		try {
			await insertAttachmentBytes(env.DB, env.ATTACHMENTS, emailId, file);
			stored.push({ filename: file.filename, sizeBytes: file.bytes.byteLength, contentType: file.type, bytes: file.bytes });
		} catch (error) {
			console.error('Failed to store inbound attachment', error);
		}
	}
	return stored;
}

async function readResendFiles(client: ResendClient, providerId: string, retryOnFailure: boolean): Promise<InboundFile[]> {
	let attachments;
	try {
		attachments = await client.listReceivedAttachments(providerId);
	} catch (error) {
		if (retryOnFailure) throw error;
		console.error('Failed to list inbound attachments', providerId, error);
		return [];
	}

	const files: InboundFile[] = [];

	for (const attachment of attachments.slice(0, MAX_ATTACHMENTS_PER_EMAIL)) {
		if (attachment.size && attachment.size > MAX_ATTACHMENT_BYTES) {
			console.warn(`Skipping oversized attachment ${attachment.filename} on ${providerId}`);
			continue;
		}
		if (!attachment.download_url) {
			if (retryOnFailure) throw new Error('Resend attachment URL is unavailable');
			continue;
		}

		try {
			const bytes = await client.downloadAttachment(attachment.download_url);
			if (bytes.byteLength > MAX_ATTACHMENT_BYTES) continue;

			const metadata = inboundAttachmentMetadata({
				disposition: attachment.content_disposition,
				contentId: attachment.content_id
			});
			files.push({
				filename: attachment.filename || 'attachment',
				type: attachment.content_type || 'application/octet-stream',
				bytes,
				...metadata
			});
		} catch (error) {
			if (retryOnFailure) throw error;
			// One bad attachment shouldn't cost us the message.
			console.error('Failed to store inbound attachment', attachment.id, error);
		}
	}

	return files;
}

/** Resend retries on non-2xx, so record ids we've already processed. */
export async function claimWebhookEvent(
	db: D1Database,
	eventId: string,
	type: string,
	now = Date.now()
): Promise<{ kind: 'claimed'; lease: string } | { kind: 'done' | 'busy' }> {
	const lease = crypto.randomUUID();
	const result = await db
		.prepare(`INSERT INTO webhook_events (id, type, lease, lease_expires_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET lease = excluded.lease, lease_expires_at = excluded.lease_expires_at
		 WHERE webhook_events.lease_expires_at <= ?`)
		.bind(eventId, type, lease, now + 120_000, now)
		.run();

	if (result.meta.changes) return { kind: 'claimed', lease };
	const current = await db.prepare('SELECT lease FROM webhook_events WHERE id = ?').bind(eventId).first<{ lease: string | null }>();
	return { kind: current?.lease === null ? 'done' : 'busy' };
}

function readString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() ? value.trim() : null;
}
