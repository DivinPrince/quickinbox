import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import { POST as webhook } from '../../routes/api/webhooks/nightmail/+server';
import { applyApproval, previewApproval, setupView } from './domain-approvals';
import { handleCloudflareInbound } from './cloudflare-inbound';
import { getEmailProviderKind, outboundProviderFor } from './context';
import { addManagedDomain, createAddress, getDomain, resolveInboundRecipients } from './domains';
import type { NightmailDomain, NightmailInboundDomain, NightmailInboundMessage, NightmailInboundWebhook } from './nightmail';
import { sendAndStore } from './outbox';
import { SendAttemptError } from './send-attempts';
import { createTestDb, insertTestUser } from './test-db';

const appUrl = 'https://app.invalid';
const owner = '00000000-0000-4000-8000-000000000001';
const session = 'fixture-browser-session';
const admin = { id: owner, email: 'admin@postroom.invalid', name: 'Admin', is_admin: true, must_change_password: false, created_at: '' };
const secretBytes = new Uint8Array(32).fill(7);
const webhookSecret = `whsec_${btoa(String.fromCharCode(...secretBytes))}`;
const compose = { to: 'sam@outside.invalid', subject: 'Hello', text: 'Are we still on?' };

function fixture() {
	const { db, sqlite } = createTestDb();
	insertTestUser(sqlite, owner);
	sqlite.query('UPDATE users SET is_admin = 1 WHERE id = ?').run(owner);
	sqlite.query("INSERT INTO sessions (id,user_id,token_hash,expires_at) VALUES (?, ?, ?, datetime('now', '+1 hour'))").run(session, owner, 'fixture-session-hash');
	const stored: string[] = [];
	const bucket = { put: async (key: string) => { stored.push(key); return null; }, delete: async () => {} } as unknown as R2Bucket;
	const env = { DB: db, ATTACHMENTS: bucket, APP_URL: appUrl, NIGHTMAIL_API_KEY: 'fake-nightmail' } as App.Platform['env'];
	return { db, sqlite, env, platform: { env } as App.Platform, stored };
}

async function sender(db: D1Database, name: string, inbound: 'nightmail' | 'cloudflare' | 'resend', outbound: 'nightmail' | 'cloudflare' | 'resend') {
	const domain = (await addManagedDomain(db, name, inbound, outbound))!;
	await db.prepare('UPDATE domains SET outbound_active = 1 WHERE id = ?').bind(domain.id).run();
	return { domain, address: await createAddress(db, { userId: owner, localPart: 'ada', domainId: domain.id }) };
}

type Call = { method: string; path: string; body: Record<string, unknown> | undefined; key: string | undefined };

function readyDomain(name: string, sending: 'pending' | 'verified' = 'verified'): NightmailDomain {
	return {
		id: 'dom_night', name, region: 'us-east-1', verified: true, ready: sending === 'verified', sending, receiving: 'pending',
		dns: [
			{ name: `nm._domainkey.${name}`, type: 'CNAME', value: 'dkim.nightmail.invalid', purpose: 'sending', status: sending },
			{ name: `bounce.${name}`, type: 'MX', value: 'feedback.nightmail.invalid', priority: 10, purpose: 'mail_from', status: sending },
			{ name: `reply.${name}`, type: 'MX', value: 'inbound.nightmail.invalid', priority: 10, purpose: 'receiving', status: 'pending' }
		]
	};
}

function mockNightmail(options: {
	name?: string;
	mx?: string[];
	domain?: NightmailDomain | null;
	inbound?: NightmailInboundDomain | null;
	webhooks?: NightmailInboundWebhook[];
	webhookStatus?: number;
	message?: NightmailInboundMessage;
	downloads?: Record<string, number>;
	workspace?: Record<string, string>;
	scopes?: { permissions: string[]; domains: string[] };
	resolvedAddress?: string;
	denyInboundDomain?: boolean;
	send?: (call: Call) => Response;
	upload?: (call: Call) => Response;
} = {}) {
	const calls: Call[] = [];
	const previous = globalThis.fetch;
	let domain = options.domain ?? null;
	let inbound = options.inbound ?? null;
	const error = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		const call = { method, path: url.pathname, body, key: (init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'] };
		calls.push(call);
		if (url.hostname === 'cloudflare-dns.com') {
			const name = url.searchParams.get('name');
			const mx = url.searchParams.get('type') === 'MX' && name === options.name ? options.mx ?? [] : [];
			return Response.json({ Status: 0, Answer: mx.map((data) => ({ name, data, type: 15 })) });
		}
		if (url.hostname === 'files.nightmail.invalid') {
			const status = options.downloads?.[url.pathname.slice(1)] ?? 200;
			return status === 200 ? new Response(`bytes of ${url.pathname.slice(1)}`) : new Response(null, { status });
		}
		assert.equal(url.hostname, 'nightmail.dev');
		const apiKey = (init?.headers as Record<string, string>).Authorization.replace(/^Bearer /, '');
		assert.equal(apiKey.startsWith('fake-'), true);
		const path = url.pathname;
		if (path === '/v1/attachments' && method === 'POST') return options.upload?.(call) ?? Response.json({ id: `att_${calls.filter((c) => c.path === path).length}` }, { status: 201 });
		if (path === '/v1/emails/send' && method === 'POST') return options.send?.(call) ?? Response.json({ id: 'em_sent', status: 'queued', simulated: false }, { status: 202 });
		if (path === '/v1/me') return Response.json({ workspaceId: options.workspace?.[apiKey] ?? 'ws_one',
			...(apiKey === 'fake-nightmail' && options.scopes ? options.scopes : { permissions: ['read', 'send'], domains: [] }) });
		if (path === '/v1/domains' && method === 'GET') return Response.json({ data: domain ? [domain] : [], nextCursor: null });
		if (path === '/v1/domains' && method === 'POST') {
			assert.equal(domain, null);
			domain = readyDomain(body.name, 'pending');
			return Response.json(domain, { status: 201 });
		}
		if (domain && path === `/v1/domains/${domain.id}`) return Response.json(domain);
		if (domain && path === `/v1/domains/${domain.id}/verify`) return Response.json(domain);
		if (domain && path === `/v1/domains/${domain.id}/receiving-host`) {
			domain = { ...domain, dns: domain.dns.map((r) => r.purpose === 'receiving' ? { ...r, name: body.host } : r) };
			return Response.json(domain);
		}
		if (domain && path === `/v1/inbound/domains/${domain.id}` && method === 'GET') {
			if (options.denyInboundDomain) return error(403, 'FORBIDDEN');
			return inbound ? Response.json(inbound) : error(404, 'NOT_FOUND');
		}
		if (domain && path === `/v1/inbound/domains/${domain.id}/enable`) {
			inbound = { id: domain.id, name: domain.name, status: 'waiting_for_mx', catchAll: body.catchAll, mx: null,
				dns: domain.dns.filter((r) => r.purpose === 'receiving').map((r) => ({ type: 'MX' as const, name: r.name, value: r.value, priority: r.priority! })) };
			return Response.json(inbound, { status: 202 });
		}
		if (path === '/v1/inbound/webhooks') return options.webhookStatus ? error(options.webhookStatus, 'TEST_ERROR') : Response.json({ data: options.webhooks ?? [], nextCursor: null });
		if (options.message && path === `/v1/inbound/messages/${options.message.id}`) return Response.json(options.message);
		if (options.resolvedAddress && path === '/v1/inbound/addresses/mbx_ada') return Response.json({ id: 'mbx_ada', address: options.resolvedAddress });
		const part = /^\/v1\/inbound\/messages\/[^/]+\/attachments\/([^/]+)$/.exec(path);
		if (part) return Response.json({ url: `https://files.nightmail.invalid/${part[1]}`, expiresAt: '' });
		throw new Error(`Unexpected mocked request ${method} ${url.hostname}${path}`);
	}) as typeof fetch;
	return { calls, writes: () => calls.filter((c) => c.method !== 'GET'), restore: () => { globalThis.fetch = previous; } };
}

test('send uploads attachments, maps reply headers and reuses the send attempt key', async () => {
	const { db, sqlite, platform, env } = fixture();
	const { address } = await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const upstream = mockNightmail();
	try {
		const attachments = [
			{ filename: 'notes.txt', type: 'text/plain', content: btoa('notes') },
			{ filename: 'logo.png', type: 'image/png', content: btoa('png'), disposition: 'inline' as const, contentId: 'logo' }
		];
		const input = { ...compose, fromAddressId: address.id, inReplyTo: 'parent@outside.invalid', references: '<root@outside.invalid>', attachments, idempotencyKey: 'retry-key-0001' };
		const first = await sendAndStore(env, outboundProviderFor(platform), admin, input);
		const replay = await sendAndStore(env, outboundProviderFor(platform), admin, input);
		assert.equal(replay.emailId, first.emailId);
		const uploads = upstream.calls.filter((c) => c.path === '/v1/attachments');
		const sends = upstream.calls.filter((c) => c.path === '/v1/emails/send');
		assert.equal(sends.length, 1);
		assert.deepEqual(uploads.map((c) => c.body), [
			{ filename: 'notes.txt', contentType: 'text/plain', disposition: 'attachment', content: btoa('notes') },
			{ filename: 'logo.png', contentType: 'image/png', disposition: 'inline', contentId: 'logo', content: btoa('png') }
		]);
		assert.match(sends[0].key!, /^[\w-]+:[0-9a-f]+$/);
		assert.deepEqual(uploads.map((c) => c.key), [`${sends[0].key}:0`, `${sends[0].key}:1`]);
		const body = sends[0].body!;
		assert.equal(body.from, 'ada@night.invalid');
		assert.equal(body.fromName, 'Admin');
		assert.deepEqual(body.to, ['sam@outside.invalid']);
		assert.deepEqual(body.replyTo, ['ada@night.invalid']);
		assert.deepEqual(body.attachments, ['att_1', 'att_2']);
		assert.deepEqual(body.headers, [
			{ name: 'In-Reply-To', value: '<parent@outside.invalid>' },
			{ name: 'References', value: '<root@outside.invalid>' }
		]);
		assert.deepEqual(sqlite.query('SELECT transport_kind, status, provider_id FROM emails').all(), [{ transport_kind: 'nightmail', status: 'sent', provider_id: 'em_sent' }]);
	} finally { upstream.restore(); }
});

test('retries keep the Idempotency-Key, refused sends retry and in-progress sends stay uncertain', async () => {
	const { db, platform, env } = fixture();
	const { address } = await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	let refuse = true;
	const refused = mockNightmail({ send: () => refuse ? Response.json({ error: { code: 'CONTENT_SCREEN_UNAVAILABLE', message: 'Screening unavailable' } }, { status: 503 }) : Response.json({ id: 'em_retry' }, { status: 202 }) });
	try {
		const input = { ...compose, fromAddressId: address.id, idempotencyKey: 'retry-key-0002' };
		await assert.rejects(sendAndStore(env, outboundProviderFor(platform), admin, input), /Screening unavailable/);
		refuse = false;
		assert.equal((await sendAndStore(env, outboundProviderFor(platform), admin, input)).providerId, 'em_retry');
		const keys = refused.calls.filter((c) => c.path === '/v1/emails/send').map((c) => c.key);
		assert.equal(keys.length, 2);
		assert.equal(keys[1], keys[0]);
	} finally { refused.restore(); }

	const busy = mockNightmail({ send: () => Response.json({ error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: 'Still running' } }, { status: 409 }) });
	try {
		const input = { ...compose, fromAddressId: address.id, idempotencyKey: 'retry-key-0003' };
		await assert.rejects(sendAndStore(env, outboundProviderFor(platform), admin, input), /still processing/);
		await assert.rejects(sendAndStore(env, outboundProviderFor(platform), admin, input),
			(error: unknown) => error instanceof SendAttemptError && error.code === 'send_outcome_unknown');
		assert.equal(busy.calls.filter((c) => c.path === '/v1/emails/send').length, 1);
	} finally { busy.restore(); }

	let failUpload = true;
	const upload = mockNightmail({ upload: () => failUpload ? new Response(null, { status: 500 }) : Response.json({ id: 'att_ok' }, { status: 201 }) });
	try {
		const input = { ...compose, fromAddressId: address.id, idempotencyKey: 'retry-key-0004', attachments: [{ filename: 'a.txt', type: 'text/plain', content: btoa('a') }] };
		await assert.rejects(sendAndStore(env, outboundProviderFor(platform), admin, input), /500/);
		assert.equal(upload.calls.some((c) => c.path === '/v1/emails/send'), false);
		failUpload = false;
		await sendAndStore(env, outboundProviderFor(platform), admin, input);
		assert.deepEqual(upload.calls.filter((c) => c.path === '/v1/emails/send').map((c) => c.body!.attachments), [['att_ok']]);
	} finally { upload.restore(); }
});

async function signedRequest(body: string, options: { id?: string; timestamp?: number; key?: Uint8Array<ArrayBuffer> } = {}) {
	const id = options.id ?? 'evt_hook_1';
	const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
	const key = await crypto.subtle.importKey('raw', options.key ?? secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
	return new Request(`${appUrl}/api/webhooks/nightmail`, { method: 'POST', body, headers: {
		'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${btoa(String.fromCharCode(...new Uint8Array(signature)))}`
	} });
}

const deliver = (env: App.Platform['env'], request: Request) => webhook({ request, platform: { env } } as Parameters<typeof webhook>[0]);

function inboundMessage(overrides: Partial<NightmailInboundMessage> = {}): NightmailInboundMessage {
	return {
		id: 'msg_in_1', from: { name: 'Sam', address: 'sam@outside.invalid' }, to: [{ name: null, address: 'ada@night.invalid' }],
		cc: [{ name: null, address: 'team@outside.invalid' }], subject: 'Lunch', text: 'Thursday?', html: '<p>Thursday?</p>',
		messageId: '<lunch@outside.invalid>', inReplyTo: '<parent@night.invalid>', references: ['<root@night.invalid>', '<parent@night.invalid>'],
		addresses: [{ id: 'mbx_ada', address: 'ada@night.invalid' }], envelopeTo: ['ada@night.invalid'], attachments: [], ...overrides
	};
}

test('webhook verifies Standard Webhooks signatures before reading the message', async () => {
	const { db, env, sqlite } = fixture();
	await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const event = JSON.stringify({ id: 'evt_1', type: 'message.received', messageId: 'msg_in_1', addressId: 'mbx_ada' });
	const upstream = mockNightmail({
		message: inboundMessage({ addresses: undefined, envelopeTo: undefined }), resolvedAddress: 'ada@night.invalid'
	});
	try {
		assert.equal((await deliver(env, await signedRequest(event))).status, 503);
		env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
		assert.equal((await deliver(env, await signedRequest(event, { key: new Uint8Array(32).fill(9) }))).status, 401);
		assert.equal((await deliver(env, await signedRequest(event, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).status, 401);
		const tampered = await signedRequest(event);
		assert.equal((await deliver(env, new Request(tampered.url, { method: 'POST', headers: tampered.headers, body: event.replace('msg_in_1', 'msg_other') }))).status, 401);
		assert.equal(upstream.calls.some((c) => c.path.startsWith('/v1/inbound/messages')), false);

		const accepted = await deliver(env, await signedRequest(event));
		assert.equal(accepted.status, 200);
		assert.equal(upstream.calls.some((c) => c.path === '/v1/inbound/addresses/mbx_ada'), true);
		assert.equal(await (await deliver(env, await signedRequest(event))).text(), 'Duplicate event ignored');
		assert.equal((await deliver(env, await signedRequest(event, { id: 'evt_hook_2' }))).status, 200);
		assert.equal((await deliver(env, await signedRequest(JSON.stringify({ type: 'message.sent', messageId: 'msg_in_1' }), { id: 'evt_hook_3' }))).status, 200);
		assert.deepEqual(sqlite.query('SELECT from_addr, from_name, to_addr, cc_addr, subject, message_id, in_reply_to, references_header, provider_id, transport_kind FROM emails').all(), [{
			from_addr: 'sam@outside.invalid', from_name: 'Sam', to_addr: 'ada@night.invalid', cc_addr: 'team@outside.invalid', subject: 'Lunch',
			message_id: 'lunch@outside.invalid', in_reply_to: 'parent@night.invalid', references_header: '<root@night.invalid> <parent@night.invalid>',
			provider_id: 'msg_in_1', transport_kind: 'nightmail'
		}]);
	} finally { upstream.restore(); }
});

test('inbound stores the body first and keeps the attachments that do arrive', async () => {
	const { db, env, sqlite, stored } = fixture();
	env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
	await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const attachment = (id: string, size = 10) => ({ id, filename: `${id}.txt`, contentType: 'text/plain', size, disposition: 'attachment', contentId: null });
	const upstream = mockNightmail({
		message: inboundMessage({ attachments: [attachment('att_fails'), attachment('att_huge', 50 * 1024 * 1024), attachment('att_ok')] }),
		downloads: { att_fails: 404 }
	});
	try {
		const response = await deliver(env, await signedRequest(JSON.stringify({ type: 'message.received', messageId: 'msg_in_1', addressId: 'mbx_ada' })));
		assert.equal(response.status, 200);
		assert.deepEqual(sqlite.query('SELECT subject, body_text FROM emails').all(), [{ subject: 'Lunch', body_text: 'Thursday?' }]);
		assert.deepEqual(sqlite.query('SELECT filename, size_bytes FROM email_attachments').all(), [{ filename: 'att_ok.txt', size_bytes: 'bytes of att_ok'.length }]);
		assert.equal(stored.length, 1);
		assert.equal(upstream.calls.some((c) => c.path.endsWith('/att_huge')), false);
	} finally { upstream.restore(); }
});

test('a webhook retry resumes a stored body without downloading an already-stored part', async () => {
	const { db, env, sqlite, stored } = fixture();
	env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
	await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const attachment = (id: string) => ({ id, filename: `${id}.txt`, contentType: 'text/plain', size: 10, disposition: 'attachment', contentId: null });
	const event = JSON.stringify({ type: 'message.received', messageId: 'msg_in_1', addressId: 'mbx_ada' });
	const first = mockNightmail({ message: inboundMessage({ attachments: [attachment('att_first')] }) });
	try {
		assert.equal((await deliver(env, await signedRequest(event))).status, 200);
		assert.equal(stored.length, 1);
	} finally { first.restore(); }

	sqlite.exec("UPDATE emails SET inbound_completed_at = NULL; UPDATE webhook_events SET lease = 'interrupted', lease_expires_at = 0;");
	const retry = mockNightmail({ message: inboundMessage({ attachments: [attachment('att_first'), attachment('att_second')] }) });
	try {
		assert.equal((await deliver(env, await signedRequest(event))).status, 200);
		assert.deepEqual(sqlite.query('SELECT body_text, inbound_completed_at IS NOT NULL AS completed FROM emails').all(), [{ body_text: 'Thursday?', completed: 1 }]);
		assert.deepEqual(sqlite.query('SELECT filename FROM email_attachments ORDER BY filename').all(), [{ filename: 'att_first.txt' }, { filename: 'att_second.txt' }]);
		assert.equal(retry.calls.some((c) => c.path.endsWith('/att_first')), false);
		assert.equal(stored.length, 2);
	} finally { retry.restore(); }
});

test('a transient attachment failure retries without losing the body or other attachments', async () => {
	const { db, env, sqlite, stored } = fixture();
	env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
	await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const attachment = (id: string) => ({ id, filename: `${id}.txt`, contentType: 'text/plain', size: 10, disposition: 'attachment', contentId: null });
	const message = inboundMessage({ attachments: [attachment('att_fails'), attachment('att_ok')] });
	const event = JSON.stringify({ type: 'message.received', messageId: message.id, addressId: 'mbx_ada' });
	const first = mockNightmail({ message, downloads: { att_fails: 503 } });
	try {
		assert.equal((await deliver(env, await signedRequest(event))).status, 500);
		assert.deepEqual(sqlite.query('SELECT body_text, inbound_completed_at FROM emails').all(), [{ body_text: 'Thursday?', inbound_completed_at: null }]);
		assert.equal(stored.length, 1);
	} finally { first.restore(); }
	const retry = mockNightmail({ message });
	try {
		assert.equal((await deliver(env, await signedRequest(event))).status, 200);
		assert.deepEqual(sqlite.query('SELECT filename FROM email_attachments ORDER BY filename').all(), [{ filename: 'att_fails.txt' }, { filename: 'att_ok.txt' }]);
		assert.equal(retry.calls.some((c) => c.path.endsWith('/att_ok')), false);
		assert.equal(stored.length, 2);
	} finally { retry.restore(); }
});

test('persistent download failures complete after three tries with the reachable files', async () => {
	const { db, env, sqlite, stored } = fixture();
	env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
	await sender(db, 'night.invalid', 'nightmail', 'nightmail');
	const attachment = (id: string) => ({ id, filename: `${id}.txt`, contentType: 'text/plain', size: 10, disposition: 'attachment', contentId: null });
	const message = inboundMessage({ attachments: [attachment('att_fails'), attachment('att_ok')] });
	const event = JSON.stringify({ type: 'message.received', messageId: message.id, addressId: 'mbx_ada' });
	const upstream = mockNightmail({ message, downloads: { att_fails: 503 } });
	try {
		for (const expected of [500, 500, 200]) assert.equal((await deliver(env, await signedRequest(event))).status, expected);
		assert.equal(await (await deliver(env, await signedRequest(event))).text(), 'Duplicate event ignored');
		assert.deepEqual(sqlite.query('SELECT body_text, inbound_attachment_attempts, inbound_completed_at IS NOT NULL AS completed FROM emails').all(),
			[{ body_text: 'Thursday?', inbound_attachment_attempts: 3, completed: 1 }]);
		assert.deepEqual(sqlite.query('SELECT filename FROM email_attachments').all(), [{ filename: 'att_ok.txt' }]);
		assert.equal(stored.length, 1);
	} finally { upstream.restore(); }
});

test('setup discovers, creates and enables Nightmail without touching existing MX', async () => {
	const { db, env } = fixture();
	env.NIGHTMAIL_SETUP_API_KEY = 'fake-setup';
	const domain = (await addManagedDomain(db, 'night.invalid', 'nightmail', 'nightmail'))!;
	const upstream = mockNightmail({ name: domain.name });
	try {
		const fresh = await setupView(env, domain);
		assert.deepEqual([fresh.inbound.state, fresh.outbound.state], ['manual', 'manual']);
		assert.deepEqual(fresh.operations.map((op) => op.action), ['nightmail-create', 'disconnect']);
		const create = await previewApproval(env, domain, owner, { action: 'nightmail-create' });
		assert.equal(create.operation.account, 'ws_one');
		await applyApproval(env, domain, owner, create.id, session);
		assert.deepEqual(upstream.writes().map((c) => [c.path, c.body]), [['/v1/domains', { name: 'night.invalid' }]]);

		const created = await setupView(env, domain);
		assert.equal(created.outbound.state, 'dns');
		assert.equal(created.outbound.reason, 'nightmailDnsOut');
		assert.deepEqual(created.outbound.records.map((r) => r.name), ['nm._domainkey.night.invalid', 'bounce.night.invalid']);
		const receive = created.operations.find((op) => op.action === 'nightmail-receive');
		assert.deepEqual(receive?.receiving, { host: 'night.invalid', enable: true });
		assert.ok(created.operations.some((op) => op.action === 'nightmail-verify'));
		const approval = await previewApproval(env, domain, owner, { action: 'nightmail-receive', direction: 'inbound' });
		await applyApproval(env, domain, owner, approval.id, session);
		assert.deepEqual(upstream.writes().slice(1).map((c) => [c.path, c.body]), [
			['/v1/domains/dom_night/receiving-host', { host: 'night.invalid' }],
			['/v1/inbound/domains/dom_night/enable', { catchAll: 'create_address' }]
		]);
		const waiting = await setupView(env, domain);
		assert.equal(waiting.inbound.state, 'dns');
		assert.deepEqual(waiting.inbound.records.map((r) => [r.name, r.value]), [['night.invalid', 'inbound.nightmail.invalid']]);
		assert.equal(waiting.operations.some((op) => op.action === 'nightmail-receive'), false);
	} finally { upstream.restore(); }

	const foreign = mockNightmail({ name: domain.name, mx: ['10 mx.other.invalid.'], domain: readyDomain(domain.name) });
	try {
		const view = await setupView(env, domain);
		assert.deepEqual([view.inbound.state, view.inbound.reason], ['conflict', 'mxConflict']);
		assert.equal(view.operations.some((op) => op.action === 'nightmail-receive'), false);
		assert.equal(foreign.writes().length, 0);
	} finally { foreign.restore(); }

	env.NIGHTMAIL_WEBHOOK_SECRET = webhookSecret;
	const ready = readyDomain(domain.name);
	const hook = { id: 'wh_1', name: 'https://other.invalid/api/webhooks/nightmail', url: '…mail', eventTypes: ['message.received'], paused: false, addressIds: null, format: 'nightmail' };
	const live = mockNightmail({
		name: domain.name, mx: ['10 inbound.nightmail.invalid.'], domain: { ...ready, dns: ready.dns.map((r) => r.purpose === 'receiving' ? { ...r, name: domain.name } : r) },
		inbound: { id: 'dom_night', name: domain.name, status: 'active', catchAll: 'create_address', mx: null, dns: [{ type: 'MX', name: domain.name, value: 'inbound.nightmail.invalid', priority: 10 }] },
		webhooks: [hook]
	});
	try {
		assert.equal((await setupView(env, domain)).inbound.reason, 'nightmailWebhook');
		hook.name = `${appUrl}/api/webhooks/nightmail`;
		const view = await setupView(env, domain);
		assert.deepEqual([view.inbound.state, view.inbound.reason, view.outbound.state, view.outbound.reason], ['done', 'nightmailReadyIn', 'done', 'nightmailReadyOut']);
		const activate = await previewApproval(env, domain, owner, { action: 'activate-outbound' });
		await applyApproval(env, domain, owner, activate.id, session);
		const saved = (await getDomain(db, domain.id))!;
		assert.deepEqual([saved.outbound_provider, saved.outbound_ref, saved.outbound_active], ['nightmail', 'dom_night', 1]);
		assert.equal(live.writes().length, 0);
	} finally { live.restore(); }
	for (const [webhookStatus, state] of [[403, 'permission'], [503, 'unavailable']] as const) {
		const approvalDenied = mockNightmail({ name: domain.name, mx: ['10 inbound.nightmail.invalid.'], domain: ready, webhookStatus,
			inbound: { id: 'dom_night', name: domain.name, status: 'active', catchAll: 'create_address', mx: null,
				dns: [{ type: 'MX', name: domain.name, value: 'inbound.nightmail.invalid', priority: 10 }] } });
		try {
			const view = await setupView(env, domain);
			assert.deepEqual([view.inbound.state, view.inbound.reason, view.outbound.state], [state, 'nightmailWebhookCheckFailed', 'done']);
		} finally { approvalDenied.restore(); }
	}

	const mismatched = mockNightmail({ name: domain.name, domain: ready, workspace: { 'fake-setup': 'ws_two' } });
	try {
		const view = await setupView(env, domain);
		assert.equal(view.outbound.reason, 'nightmailSendKey');
		assert.equal(view.operations.some((op) => op.action.startsWith('nightmail-')), false);
	} finally { mismatched.restore(); }
	for (const scopes of [{ permissions: ['read'], domains: [] }, { permissions: ['read', 'send'], domains: ['other.invalid'] }]) {
		const limited = mockNightmail({ name: domain.name, domain: ready, scopes });
		try {
			const view = await setupView(env, domain);
			assert.equal(view.outbound.reason, 'nightmailSendKey');
			assert.equal(view.operations.some((op) => op.action.startsWith('activate-outbound')), false);
			const previous = { ...domain, outbound_provider: 'resend' as const };
			const change = await setupView(env, previous, { direction: 'outbound', provider: 'nightmail' });
			assert.equal(change.operations.some((op) => op.action === 'switch-outbound'), false);
		} finally { limited.restore(); }
	}

	delete env.NIGHTMAIL_SETUP_API_KEY;
	const restricted = mockNightmail({ name: domain.name, domain: ready, denyInboundDomain: true });
	try {
		const view = await setupView(env, domain);
		assert.deepEqual([view.inbound.state, view.outbound.state], ['permission', 'done']);
	} finally { restricted.restore(); }

	delete env.NIGHTMAIL_API_KEY;
	const view = await setupView(env, domain);
	assert.deepEqual([view.inbound.state, view.outbound.state], ['permission', 'permission']);
});

test('split routing sends through Nightmail while Cloudflare receives, and Nightmail never receives for others', async () => {
	const { db, env, platform } = fixture();
	env.EMAIL = { send: async () => ({ messageId: 'cf-id' }) };
	const { address } = await sender(db, 'split.invalid', 'cloudflare', 'nightmail');
	await db.prepare(`INSERT INTO domains (id, name) VALUES ('legacy-resend-id', 'legacy.invalid'), ('cf.invalid', 'cf.invalid')`).run();
	assert.equal((await outboundProviderFor(platform)(address)).kind, 'nightmail');
	const recipients = ['ada@split.invalid', 'ada@legacy.invalid', 'ada@cf.invalid'];
	assert.deepEqual((await resolveInboundRecipients(db, recipients, 'nightmail')).map((r) => r.kind), ['wrong_provider', 'wrong_provider', 'wrong_provider']);
	assert.deepEqual((await resolveInboundRecipients(db, recipients, 'cloudflare')).map((r) => r.kind), ['owned', 'wrong_provider', 'wrong_provider']);
	const rejects: string[] = [];
	const smtp = { from: 'sam@outside.invalid', to: 'ada@split.invalid', headers: new Headers(), setReject: (reason: string) => { rejects.push(reason); },
		raw: new Response('From: sam@outside.invalid\r\nTo: ada@split.invalid\r\nSubject: Split\r\n\r\nBody').body! };
	await handleCloudflareInbound(smtp, env);
	assert.deepEqual(rejects, []);
});

test('Nightmail as the default leaves unpinned legacy domains on their original providers', async () => {
	const { db, env, platform } = fixture();
	env.RESEND_API_KEY = 'fake-resend';
	env.EMAIL = { send: async () => ({ messageId: 'cf-id' }) };
	await db.prepare(`INSERT INTO domains (id, name) VALUES ('legacy-resend-id', 'legacy.invalid'), ('cf.invalid', 'cf.invalid')`).run();
	const resendFrom = await createAddress(db, { userId: owner, localPart: 'ada', domainId: 'legacy-resend-id' });
	const cfFrom = await createAddress(db, { userId: owner, localPart: 'ada', domainId: 'cf.invalid' });
	assert.equal(getEmailProviderKind(platform), 'nightmail');
	assert.deepEqual([(await outboundProviderFor(platform)(resendFrom)).kind, (await outboundProviderFor(platform)(cfFrom)).kind], ['resend', 'resend']);
	env.EMAIL_PROVIDER = 'nightmail';
	assert.deepEqual([(await outboundProviderFor(platform)(resendFrom)).kind, (await outboundProviderFor(platform)(cfFrom)).kind], ['resend', 'cloudflare']);
	assert.deepEqual((await resolveInboundRecipients(db, ['ada@legacy.invalid', 'ada@cf.invalid'], 'cloudflare', 'nightmail')).map((r) => r.kind), ['wrong_provider', 'owned']);
	assert.deepEqual((await resolveInboundRecipients(db, ['ada@legacy.invalid', 'ada@cf.invalid'], 'resend', 'nightmail')).map((r) => r.kind), ['owned', 'owned']);
	env.EMAIL_PROVIDER = 'cloudflare';
	assert.equal((await outboundProviderFor(platform)(resendFrom)).kind, 'cloudflare');
});

test('provider pins written by the previous Worker after migration remain effective', async () => {
	const { db, sqlite } = fixture();
	sqlite.exec("INSERT INTO domains (id, name, inbound_provider, outbound_provider) VALUES ('old', 'old.invalid', 'cloudflare', 'resend')");
	const before = await getDomain(db, 'old');
	assert.deepEqual([before?.inbound_provider, before?.outbound_provider], ['cloudflare', 'resend']);
	sqlite.exec("UPDATE domains SET inbound_provider = 'resend' WHERE id = 'old'");
	const after = await getDomain(db, 'old');
	assert.deepEqual([after?.inbound_provider, after?.outbound_provider], ['resend', 'resend']);
	sqlite.exec("UPDATE domains SET inbound_provider_kind = 'nightmail' WHERE id = 'old'; UPDATE domains SET outbound_provider = 'cloudflare' WHERE id = 'old'");
	const split = await getDomain(db, 'old');
	assert.deepEqual([split?.inbound_provider, split?.outbound_provider], ['nightmail', 'cloudflare']);
});
