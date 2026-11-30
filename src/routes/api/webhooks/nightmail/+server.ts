import { json, text, type RequestHandler } from '@sveltejs/kit';
import { claimWebhookEvent } from '$lib/server/inbound';
import { createNightmailClient } from '$lib/server/nightmail';
import { handleNightmailInbound, nightmailDelivery, receivedEvents, type NightmailWebhookEvent } from '$lib/server/nightmail-inbound';
import { verifyWebhookSignature } from '$lib/server/webhook';

/**
 * Nightmail inbound webhook receiver. Create it in Nightmail → Inbound →
 * Webhooks for https://<your-app>/api/webhooks/nightmail with message.received.
 */
export const POST: RequestHandler = async ({ request, platform }) => {
	const db = platform?.env.DB;
	const bucket = platform?.env.ATTACHMENTS;
	if (!db || !bucket) {
		return json({ error: 'Storage unavailable' }, { status: 503 });
	}

	const secret = platform?.env.NIGHTMAIL_WEBHOOK_SECRET;
	const apiKey = platform?.env.NIGHTMAIL_API_KEY;
	if (!secret || !apiKey) {
		console.error('Rejected Nightmail webhook: NIGHTMAIL_WEBHOOK_SECRET or NIGHTMAIL_API_KEY is not configured');
		return json({ error: 'Webhook not configured' }, { status: 503 });
	}

	const rawBody = await request.text();
	const verified = await verifyWebhookSignature(request.headers, rawBody, secret);
	if (!verified.ok) {
		console.warn('Rejected Nightmail webhook signature:', verified.reason);
		return json({ error: 'Invalid signature' }, { status: 401 });
	}

	let event: NightmailWebhookEvent;
	try {
		event = JSON.parse(rawBody) as NightmailWebhookEvent;
	} catch {
		return json({ error: 'Invalid JSON payload' }, { status: 400 });
	}

	const type = event?.type ?? event?.event;
	if (!type) return json({ error: 'Missing event type' }, { status: 400 });
	if (!receivedEvents.includes(type)) return json({ ok: true, handled: false, note: `Ignored ${type}` });
	const delivery = nightmailDelivery(event);
	if (!delivery) return json({ error: 'Missing message id' }, { status: 400 });

	const eventId = `nightmail:${request.headers.get('webhook-id')}`;
	const claim = await claimWebhookEvent(db, eventId, type);
	if (claim.kind === 'done') return text('Duplicate event ignored');
	if (claim.kind !== 'claimed') return text('Delivery still processing', { status: 503 });

	const deliveryTask = handleNightmailInbound(
		delivery,
		{
			DB: db,
			ATTACHMENTS: bucket,
			VAPID_PUBLIC_KEY: platform?.env.VAPID_PUBLIC_KEY,
			VAPID_PRIVATE_KEY: platform?.env.VAPID_PRIVATE_KEY,
			VAPID_SUBJECT: platform?.env.VAPID_SUBJECT,
			TELEGRAM_BOT_TOKEN: platform?.env.TELEGRAM_BOT_TOKEN,
			TELEGRAM_CHAT_ID: platform?.env.TELEGRAM_CHAT_ID,
			TELEGRAM_THREAD_ID: platform?.env.TELEGRAM_THREAD_ID,
			APP_URL: platform?.env.APP_URL,
			TYPESAFE_API_KEY: platform?.env.TYPESAFE_API_KEY,
			waitUntil: platform?.ctx ? (promise) => platform.ctx.waitUntil(promise) : undefined
		},
		createNightmailClient(apiKey)
	).then(async (outcome) => {
		const completed = await db.prepare('UPDATE webhook_events SET lease = NULL, lease_expires_at = NULL WHERE id = ? AND lease = ?')
			.bind(eventId, claim.lease).run();
		if (!completed.meta.changes) return text('Delivery is being retried', { status: 503 });
		return json({ ok: true, ...outcome });
	}).catch(async (error) => {
		await db.prepare('DELETE FROM webhook_events WHERE id = ? AND lease = ?').bind(eventId, claim.lease).run();
		console.error('Nightmail webhook handling failed', type, error);
		return json({ error: error instanceof Error ? error.message : 'Webhook handling failed' }, { status: 500 });
	});
	platform?.ctx?.waitUntil(deliveryTask);
	return deliveryTask;
};
