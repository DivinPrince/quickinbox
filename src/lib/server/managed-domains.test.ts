import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { R2Bucket } from '@cloudflare/workers-types';
import { POST } from '../../routes/api/admin/domains/+server';
import { applyApproval, previewApproval, setupView } from './domain-approvals';
import { handleCloudflareInbound } from './cloudflare-inbound';
import { outboundProviderFor } from './context';
import { addManagedDomain, createAddress, getDomain, listDomains, resolveInboundRecipients, setCatchallUser } from './domains';
import { importLegacyDomains, previewLegacyDomains } from './domain-import';
import { normalizeHostname } from './domain-hostname';
import { claimWebhookEvent, handleResendWebhook } from './inbound';
import { insertEmail, updateEmailStatusByProviderId } from './mail-store';
import { sendAndStore } from './outbox';
import { createResendClient, type ResendClient, type ResendDomain } from './resend';
import { createTestDb, insertTestUser } from './test-db';

const account = 'a'.repeat(32);
const zone = 'b'.repeat(32);
const tokenId = 'c'.repeat(32);
const worker = 'quickinbox-demo';
const appUrl = 'https://app.invalid';
const origin = new URL(appUrl);
const owner = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const session = 'fixture-browser-session';
const version = '00000000-0000-4000-8000-000000000003';
const admin = { id: owner, email: 'admin@postroom.invalid', name: 'Admin', is_admin: true, must_change_password: false, created_at: '' };
const records = [
	{ record: 'SPF', name: 'send', value: 'mx.return.invalid', type: 'MX', priority: 10, ttl: 'Auto', status: 'pending' },
	{ record: 'SPF', name: 'send', value: 'v=spf1 include:return.invalid ~all', type: 'TXT', ttl: 'Auto', status: 'pending' },
	{ record: 'DKIM', name: 'resend._domainkey', value: 'p=fixture-public-key', type: 'TXT', ttl: 'Auto', status: 'pending' }
];

function fixture(through?: string) {
	const { db, sqlite } = createTestDb(through);
	insertTestUser(sqlite, owner);
	insertTestUser(sqlite, other);
	sqlite.query("UPDATE users SET is_admin = 1 WHERE id = ?").run(owner);
	sqlite.query("INSERT INTO sessions (id,user_id,token_hash,expires_at) VALUES (?, ?, ?, datetime('now', '+1 hour'))").run(session, owner, 'fixture-session-hash');
	const env = { DB: db, ATTACHMENTS: {} as R2Bucket } as App.Platform['env'];
	const platform = { env } as App.Platform;
	return { db, sqlite, env, platform };
}

function route(env: App.Platform['env'], body: unknown, options: { auth?: App.Locals['authMethod']; isAdmin?: boolean; origin?: string } = {}) {
	return POST({
		platform: { env }, url: origin,
		locals: { authMethod: options.auth ?? 'session', user: { ...admin, is_admin: options.isAdmin ?? true } },
		request: new Request(`${appUrl}/api/admin/domains`, {
			method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: options.origin ?? appUrl }
		})
	} as Parameters<typeof POST>[0]);
}

function mockProviders(options: { name: string; mx?: string[]; cloudflare?: boolean; resend?: ResendDomain | null; deny?: boolean; scope?: string[]; wrongAccount?: boolean; cloudflareConflicts?: boolean; timeoutAfterCreate?: boolean } ) {
	const requests: { method: string; path: string; body: unknown }[] = [];
	const previous = globalThis.fetch;
	let remote = options.resend === undefined ? null : options.resend;
	let routing = false;
	let routed = false;
	const cfRecords = [
		{ type: 'MX', name: options.name, content: 'route1.mx.cloudflare.net', priority: 10, ttl: 1 },
		{ type: 'TXT', name: options.name, content: 'v=spf1 include:_spf.mx.cloudflare.net ~all', ttl: 1 }
	];
	const ns = ['a.ns.cloudflare.com', 'b.ns.cloudflare.com'];
	const list = (data: unknown[]) => Response.json({ object: 'list', data, has_more: false });
	const cf = (result: unknown) => Response.json({ success: true, result });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
		requests.push({ method, path: url.pathname, body });
		if (url.hostname === 'cloudflare-dns.com') {
			const name = url.searchParams.get('name');
			const mx = options.mx ?? (routing ? ['10 route1.mx.cloudflare.net.'] : []);
			return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'NS' ?
				(options.cloudflare && name === options.name ? ns.map((data) => ({ name, data, type: 2 })) : []) : mx.map((data) => ({ name, data, type: 15 })) });
		}
		if (url.hostname === 'api.resend.com') {
			if (options.deny) return new Response(null, { status: 403 });
			if (url.pathname === '/api-keys') return list([{ id: 'setup-account-reference', name: 'setup' }]);
			if (url.pathname === '/webhooks') return list([{ id: 'hook-one', endpoint: `${appUrl}/api/webhooks/resend`, status: 'enabled', events: ['email.received'] }]);
			if (url.pathname === '/domains' && method === 'GET') return list(remote ? [remote] : []);
			if (url.pathname === '/domains' && method === 'POST') {
				assert.equal(remote, null);
				remote = { id: 'resend-domain-id', name: options.name, created_at: '', region: 'us-east-1', status: 'not_started', capabilities: body.capabilities,
					records: records.map((record) => ({ ...record, status: 'not_started' })) };
				if (options.timeoutAfterCreate) throw new Error('Response lost');
				return Response.json(remote);
			}
			if (remote && url.pathname === `/domains/${remote.id}` && method === 'GET') return Response.json(remote);
			if (remote && url.pathname === `/domains/${remote.id}` && method === 'PATCH') {
				remote = { ...remote, capabilities: { ...remote.capabilities, ...body.capabilities } };
				return Response.json({ id: remote.id });
			}
			if (remote && url.pathname === `/domains/${remote.id}/verify` && method === 'POST') {
				remote = { ...remote, status: 'pending' };
				return Response.json({ id: remote.id });
			}
			if (url.pathname === '/emails') return Response.json({ id: 'resend-send-result' });
		}
		if (url.hostname === 'api.cloudflare.com' && options.cloudflare) {
			const path = url.pathname.replace('/client/v4', '');
			if (path === '/zones') return cf([{ id: zone, name: options.name, status: 'active', account: { id: options.wrongAccount ? other : account }, name_servers: ns }]);
			if (path === `/accounts/${account}/tokens/verify`) return cf({ id: tokenId, status: 'active' });
			if (path === `/accounts/${account}/tokens/${tokenId}`) return cf({ id: tokenId, status: 'active', policies: [{ effect: 'allow', resources: { [`com.cloudflare.api.account.zone.${zone}`]: '*' }, permission_groups: options.scope?.map((name) => ({ name })) ?? [] }] });
			if (path === `/accounts/${account}/workers/scripts`) return cf([{ id: worker, handlers: ['fetch', 'email'] }]);
			if (path === `/accounts/${account}/workers/scripts/${worker}/versions/${version}`) return cf({ id: version });
			if (path === `/zones/${zone}/email/routing`) return cf({ enabled: routing, status: routing ? 'ready' : 'unconfigured', name: options.name });
			if (path === `/zones/${zone}/email/routing/dns` && method === 'GET') return cf(cfRecords);
			if (path === `/zones/${zone}/email/routing/dns` && method === 'POST') { routing = true; return cf({ enabled: true }); }
			if (path === `/zones/${zone}/email/routing/rules`) return cf([]);
			if (path === `/zones/${zone}/email/routing/rules/catch_all` && method === 'GET') return cf({ id: 'catch-all-id', enabled: routed, actions: routed ? [{ type: 'worker', value: [worker] }] : [{ type: 'drop' }] });
			if (path === `/zones/${zone}/email/routing/rules/catch_all` && method === 'PUT') { routed = true; return cf({ id: 'catch-all-id' }); }
			if (path === `/zones/${zone}/email/sending/subdomains`) return cf([]);
			if (path === `/zones/${zone}/dns_records` && method === 'GET') return cf(options.cloudflareConflicts && url.searchParams.get('name.exact') === options.name ? [{ type: 'TXT', name: options.name, content: 'v=spf1 include:old.invalid ~all' }] : []);
			if (path === `/zones/${zone}/dns_records/batch` && method === 'POST') return cf({ posts: body.posts });
		}
		throw new Error(`Unexpected mocked request ${method} ${url.hostname}${url.pathname}`);
	}) as typeof fetch;
	return { requests, writes: () => requests.filter((r) => r.method !== 'GET'), restore: () => { globalThis.fetch = previous; } };
}

function resendEnv(env: App.Platform['env']) {
	Object.assign(env, { APP_URL: appUrl, RESEND_API_KEY: 'fake-sending', RESEND_SETUP_API_KEY: 'fake-setup', RESEND_SETUP_ACCOUNT_KEY_ID: 'setup-account-reference', RESEND_WEBHOOK_SECRET: 'fake-webhook' });
}

function cloudflareEnv(env: App.Platform['env']) {
	Object.assign(env, { CLOUDFLARE_SETUP_API_TOKEN: 'fake-cf', CLOUDFLARE_SETUP_POLICY_TOKEN: 'fake-policy', CLOUDFLARE_SETUP_ACCOUNT_ID: account, CLOUDFLARE_SETUP_WORKER: worker, CF_VERSION_METADATA: { id: version } });
}

test('upgrade and repeat import preserve active legacy identities, report ambiguity and retain tombstones', async () => {
	const { db, env, platform, sqlite } = fixture('0030');
	env.EMAIL_PROVIDER = 'cloudflare';
	env.CLOUDFLARE_MAIL_DOMAINS = 'old.invalid, unconnected.invalid, @OLD.invalid, other-new.invalid';
	env.EMAIL = { send: async () => ({ messageId: 'cloudflare-id' }) };
	sqlite.exec(`INSERT INTO domains (id, name, sending_enabled, receiving_enabled) VALUES ('old.invalid','old.invalid',0,1), ('legacy-resend-id','legacy.invalid',1,1);
		INSERT INTO addresses (id,user_id,domain_id,address,is_default) VALUES ('legacy-address','${owner}','old.invalid','ada@old.invalid',1);
		INSERT INTO emails (id,user_id,domain_id,address_id,direction,from_addr,to_addr,subject) VALUES ('legacy-message','${owner}','old.invalid','legacy-address','inbound','u@outside.invalid','ada@old.invalid','Existing');`);
	sqlite.exec(readFileSync(new URL('../../../migrations/0031_managed_domains.sql', import.meta.url), 'utf8'));
	sqlite.exec(readFileSync(new URL('../../../migrations/0032_nightmail_provider.sql', import.meta.url), 'utf8'));
	const before = await getDomain(db, 'old.invalid');
	assert.equal(before?.outbound_provider, null);
	const preview = await previewLegacyDomains(env);
	assert.equal(preview.rows.find((r) => r.id === 'legacy-resend-id')?.conflict, true);
	assert.deepEqual(await importLegacyDomains(env, preview), { applied: ['unconnected.invalid', 'other-new.invalid'], skipped: [] });
	assert.equal(await importLegacyDomains(env, preview), null);
	const again = await previewLegacyDomains(env);
	assert.deepEqual(await importLegacyDomains(env, again), { applied: [], skipped: [] });
	const saved = (await getDomain(db, 'old.invalid'))!;
	assert.equal(saved.outbound_provider, null);
	assert.equal(saved.sending_enabled, false);
	assert.equal(saved.outbound_active, 0);
	assert.deepEqual(sqlite.query('SELECT id,domain_id,address_id FROM emails').all(), [{ id: 'legacy-message', domain_id: 'old.invalid', address_id: 'legacy-address' }]);
	const noMx = mockProviders({ name: 'old.invalid' });
	try {
		const approval = await previewApproval(env, saved, owner, { action: 'disconnect' });
		await applyApproval(env, saved, owner, approval.id, session);
		await assert.rejects(outboundProviderFor(platform)({ domain_id: saved.id, address: 'ada@old.invalid' } as never), /not connected/);
		assert.equal((await listDomains(db)).some((r) => r.id === saved.id), false);
		assert.equal((await previewLegacyDomains(env)).discovery.some((r) => r.name === saved.name), false);
		assert.equal(await addManagedDomain(db, saved.name, 'resend', 'resend'), null);
		const tombstone = (await getDomain(db, saved.id))!;
		assert.deepEqual((await setupView(env, tombstone)).operations.map((o) => o.action), ['reconnect']);
		const reconnect = await previewApproval(env, tombstone, owner, { action: 'reconnect' });
		await applyApproval(env, tombstone, owner, reconnect.id, session);
		assert.equal((await getDomain(db, saved.id))?.disconnected_at, null);
	} finally { noMx.restore(); }
});

test('domain API requires same-origin admin browser auth and validates normalized unique hostnames', async () => {
	const { env, db } = fixture();
	const body = { intent: 'add', name: ' Postroom.INVALID. ', inbound: 'cloudflare', outbound: 'resend' };
	assert.equal((await route(env, body, { isAdmin: false })).status, 403);
	assert.equal((await route(env, body, { auth: 'api_token' })).status, 403);
	assert.equal((await route(env, body, { origin: 'https://another.invalid' })).status, 403);
	assert.equal((await route(env, { ...body, name: 'https://unsafe.invalid' })).status, 400);
	assert.equal((await route(env, { ...body, outbound: 'google' })).status, 400);
	assert.equal((await route(env, { ...body, providerToken: 'unexpected' })).status, 400);
	assert.equal((await route(env, body)).status, 201);
	assert.equal((await route(env, body)).status, 409);
	assert.equal((await listDomains(db))[0].name, 'postroom.invalid');
	assert.equal(normalizeHostname('münchen.invalid'), 'xn--mnchen-3ya.invalid');
	for (const invalid of ['0x01.0x01.0x01.0x01', 'host..invalid', 'user@name.invalid', 'host.invalid:443', 'host.invalid/path', '*.invalid']) assert.equal(normalizeHostname(invalid), null);
});

test('Resend preview is read-only, tied to the account, admin and domain, and creation retries rediscover instead of duplicating', async () => {
	const { env, db, sqlite } = fixture();
	resendEnv(env);
	const name = 'ledger.invalid';
	const domain = (await addManagedDomain(db, name, 'cloudflare', 'resend'))!;
	const another = (await addManagedDomain(db, 'another.invalid', 'cloudflare', 'resend'))!;
	const options = { name, mx: ['10 mx.old.invalid.'], timeoutAfterCreate: true };
	const upstream = mockProviders(options);
	try {
		const view = await setupView(env, domain);
		assert.equal(view.inbound.state, 'conflict');
		const preview = await previewApproval(env, domain, owner, { action: 'resend-create' });
		assert.deepEqual(preview.operation.capabilities, { sending: 'enabled', receiving: 'disabled' });
		assert.equal(preview.operation.account, 'setup-account-reference');
		await assert.rejects(applyApproval(env, domain, other, preview.id, session), /approvalMissing/);
		await assert.rejects(applyApproval(env, another, owner, preview.id, session), /approvalMissing/);
		assert.equal(upstream.writes().length, 0);
		env.RESEND_SETUP_ACCOUNT_KEY_ID = 'different-account';
		await assert.rejects(applyApproval(env, domain, owner, preview.id, session), /planChanged/);
		assert.equal(upstream.writes().length, 0);
		env.RESEND_SETUP_ACCOUNT_KEY_ID = 'setup-account-reference';
		const next = await previewApproval(env, domain, owner, { action: 'resend-create' });
		await assert.rejects(applyApproval(env, domain, owner, next.id, session), /applyFailed/);
		assert.deepEqual(upstream.writes().map((r) => r.path), ['/domains']);
		const updated = await setupView(env, domain);
		assert.equal(updated.outbound.state, 'dns');
		assert.equal(updated.outbound.records.find((r) => r.type === 'TXT')?.value, records[1].value);
		assert.equal(updated.operations.some((r) => r.action === 'resend-create'), false);
		await assert.rejects(previewApproval(env, domain, owner, { action: 'resend-verify' }), /applyFailed/);
		sqlite.query("UPDATE domain_approvals SET expires_at = 0 WHERE state = 'uncertain'").run();
		const verify = await previewApproval(env, domain, owner, { action: 'resend-verify' });
		await applyApproval(env, domain, owner, verify.id, session);
		await applyApproval(env, domain, owner, verify.id, session);
		assert.deepEqual(upstream.writes().map((r) => r.path), ['/domains', '/domains/resend-domain-id/verify']);
	} finally { upstream.restore(); }
});

test('outbound-only Resend verification works with Cloudflare receiving, even with old Resend MX records', async () => {
	const { env, db } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'split.invalid', 'cloudflare', 'resend'))!;
	const resendMx = { record: 'MX', name: domain.name, value: 'mx.resend.invalid', type: 'MX', priority: 10, ttl: 'Auto', status: 'verified' };
	const upstream = mockProviders({ name: domain.name, mx: ['10 route1.mx.cloudflare.net.'], resend: {
		id: 'resend-split', name: domain.name, created_at: '', region: 'us-east-1', status: 'not_started',
		capabilities: { sending: 'enabled', receiving: 'disabled' }, records: [...records, resendMx]
	} });
	try {
		const view = await setupView(env, domain);
		assert.equal(view.outbound.state, 'dns');
		assert.ok(view.operations.some((op) => op.action === 'resend-verify'));
		assert.equal(upstream.writes().length, 0);
		const approval = await previewApproval(env, domain, owner, { action: 'resend-verify' });
		await applyApproval(env, domain, owner, approval.id, session);
		assert.deepEqual(upstream.writes().map(({ method, path }) => [method, path]), [['POST', '/domains/resend-split/verify']]);
		assert.equal((await getDomain(db, domain.id))?.inbound_provider, 'cloudflare');
		const receiving = await setupView(env, domain, { direction: 'inbound', provider: 'resend' });
		assert.equal(receiving.inbound.state, 'conflict');
		assert.equal(receiving.operations.some((op) => op.action === 'resend-verify'), false);
	} finally { upstream.restore(); }
});

test('Cloudflare Routing and DNS writes are individually gated, and MX, SPF, account and target drift block writes', async () => {
	const { env, db } = fixture();
	cloudflareEnv(env);
	const name = 'incoming.invalid';
	const domain = (await addManagedDomain(db, name, 'cloudflare', 'cloudflare'))!;
	const options = { name, cloudflare: true, scope: ['DNS Write'], mx: undefined as string[] | undefined, cloudflareConflicts: false, wrongAccount: false };
	const upstream = mockProviders(options);
	try {
		assert.equal((await setupView(env, domain)).operations.some((r) => r.action === 'cf-enable'), false);
		options.scope.push('Zone Settings Write', 'Email Routing Rules Write');
		options.wrongAccount = true;
		assert.equal((await setupView(env, domain)).operations.some((r) => r.action === 'cf-enable'), false);
		options.wrongAccount = false;
		options.cloudflareConflicts = true;
		assert.equal((await setupView(env, domain)).operations.some((r) => r.action === 'cf-enable'), false);
		options.cloudflareConflicts = false;
		const old = await previewApproval(env, domain, owner, { action: 'cf-enable' });
		options.mx = ['10 mx.old.invalid.'];
		await assert.rejects(applyApproval(env, domain, owner, old.id, session), /planChanged/);
		assert.equal(upstream.writes().length, 0);
		options.mx = undefined;
		const enable = await previewApproval(env, domain, owner, { action: 'cf-enable' });
		assert.equal(enable.operation.records?.length, 2);
		env.CLOUDFLARE_SETUP_WORKER = 'different-worker';
		await assert.rejects(applyApproval(env, domain, owner, enable.id, session), /planChanged/);
		assert.equal(upstream.writes().length, 0);
		env.CLOUDFLARE_SETUP_WORKER = worker;
		const valid = await previewApproval(env, domain, owner, { action: 'cf-enable' });
		await applyApproval(env, domain, owner, valid.id, session);
		assert.deepEqual(upstream.writes().map((r) => [r.method, r.path]), [['POST', `/client/v4/zones/${zone}/email/routing/dns`]]);
		assert.equal((await setupView(env, domain)).inbound.state, 'manual');
		options.mx = ['10 mx.old.invalid.'];
		assert.equal((await setupView(env, domain)).inbound.state, 'conflict');
	} finally { upstream.restore(); }
});

test('denied provider reads preserve active transport and offer actionable manual setup without records', async () => {
	const { env, db, sqlite } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'active.invalid', 'cloudflare', 'resend'))!;
	sqlite.query('UPDATE domains SET sending_enabled=1, outbound_active=1 WHERE id=?').run(domain.id);
	const upstream = mockProviders({ name: domain.name, deny: true, mx: ['10 mx.old.invalid.'] });
	try {
		const response = await route(env, { intent: 'inspect', domainId: domain.id });
		assert.equal(response.status, 200);
		const { view } = await response.json();
		assert.equal(view.outbound.state, 'permission');
		assert.equal(view.outbound.url, 'https://resend.com/domains');
		assert.equal(view.outbound.records.length, 0);
		assert.equal(view.inbound.state, 'conflict');
		assert.equal((await getDomain(db, domain.id))?.sending_enabled, true);
		assert.equal(upstream.writes().length, 0);
	} finally { upstream.restore(); }
});

test('authorized sender domain chooses transport; Resend statuses do not touch Cloudflare rows', async () => {
	const { env, db, platform, sqlite } = fixture();
	resendEnv(env);
	env.EMAIL = { send: async (message) => { assert.equal((message.from as { email: string }).email, 'ada@cloud.invalid'); return { messageId: 'resend-send-result' }; } };
	const direct = (await addManagedDomain(db, 'cloud.invalid', 'cloudflare', 'cloudflare'))!;
	const resend = (await addManagedDomain(db, 'resend.invalid', 'resend', 'resend'))!;
	const mixed = (await addManagedDomain(db, 'mixed.invalid', 'cloudflare', 'resend'))!;
	const addresses = await Promise.all([direct, resend, mixed].map((d) => createAddress(db, { userId: owner, localPart: 'ada', domainId: d.id })));
	sqlite.exec('UPDATE domains SET outbound_active = 1');
	const upstream = mockProviders({ name: mixed.name });
	try {
		const compose = { to: 'me@outside.invalid', subject: 'Test', text: 'Content' };
		for (const from of addresses) await sendAndStore(env, outboundProviderFor(platform), admin, { ...compose, fromAddressId: from.id });
		await assert.rejects(sendAndStore(env, outboundProviderFor(platform), { ...admin, id: other }, { ...compose, fromAddressId: addresses[0].id }), /No sending address/);
		assert.deepEqual(sqlite.query('SELECT transport_kind AS transport,status FROM emails ORDER BY rowid').all(), [
			{ transport: 'cloudflare', status: 'sent' }, { transport: 'resend', status: 'queued' }, { transport: 'resend', status: 'queued' }
		]);
		await updateEmailStatusByProviderId(db, 'resend-send-result', 'delivered');
		assert.deepEqual(sqlite.query('SELECT status FROM emails ORDER BY rowid').all().map((r) => r.status), ['sent', 'delivered', 'delivered']);
	} finally { upstream.restore(); }
});

test('both providers route only impacted/SMTP recipients and do not double-insert on retries', async () => {
	const { env, db, sqlite } = fixture();
	const cloud = (await addManagedDomain(db, 'cloud.invalid', 'cloudflare', 'resend'))!;
	const resend = (await addManagedDomain(db, 'resend.invalid', 'resend', 'resend'))!;
	await createAddress(db, { userId: other, domainId: resend.id, localPart: 'r' });
	await createAddress(db, { userId: other, domainId: cloud.id, localPart: 'c' });
	await setCatchallUser(db, cloud.id, owner);
	const rejects: string[] = [];
	const smtp = (to: string) => ({ from: 's@outside.invalid', to, headers: new Headers(),
		raw: new Response('From: s@outside.invalid\r\nTo: r@resend.invalid, c@cloud.invalid\r\nMessage-ID: <shared@outside.invalid>\r\nSubject: Hello\r\n\r\nBody').body!,
		setReject: (reason: string) => { rejects.push(reason); } });
	await handleCloudflareInbound(smtp('alias@cloud.invalid'), env);
	await handleCloudflareInbound(smtp('alias@cloud.invalid'), env);
	await handleCloudflareInbound(smtp('c@cloud.invalid'), env);
	await handleCloudflareInbound(smtp('r@resend.invalid'), env);
	assert.equal(rejects.length, 1);
	const event = { type: 'email.received', data: { email_id: 'upstream-id', to: ['r@resend.invalid', 'c@cloud.invalid'] } };
	const client = {
		getReceivedEmail: async () => ({ from: 's@outside.invalid', to: ['c@cloud.invalid'], cc: ['alias@cloud.invalid'], received_for: ['c@cloud.invalid'], subject: 'Hello', text: 'Body', html: null }),
		listReceivedAttachments: async () => []
	} as unknown as ResendClient;
	await assert.rejects(handleResendWebhook(event, env, { ...client, getReceivedEmail: async () => { throw new Error('temporary provider failure'); } }), /temporary provider failure/);
	await handleResendWebhook(event, env, client);
	await handleResendWebhook(event, env, client);
	await assert.rejects(handleResendWebhook({ ...event, data: { ...event.data, email_id: 'wrong', to: ['c@cloud.invalid'] } }, env, client), /No impacted recipient/);
	assert.deepEqual(sqlite.query('SELECT user_id, to_addr, transport_kind AS transport FROM emails ORDER BY rowid').all(), [
		{ user_id: owner, to_addr: 'alias@cloud.invalid', transport: 'cloudflare' },
		{ user_id: other, to_addr: 'c@cloud.invalid', transport: 'cloudflare' },
		{ user_id: other, to_addr: 'r@resend.invalid', transport: 'resend' }
	]);
});

test('routing revision guards a pending insert and webhook leases never acknowledge in-flight work as done', async () => {
	const { db, sqlite } = fixture();
	const domain = (await addManagedDomain(db, 'incoming.invalid', 'resend', 'resend'))!;
	const r = (await resolveInboundRecipients(db, ['to@incoming.invalid'], 'resend'))[0];
	assert.equal(r.kind, 'owned');
	await setCatchallUser(db, domain.id, owner);
	await assert.rejects(insertEmail(db, { userId: owner, direction: 'inbound', from: 'x@outside.invalid', to: 'to@incoming.invalid', subject: 'Old route', domainId: domain.id,
		transport: 'resend', inboundDelivery: { key: 'same', revision: domain.routing_revision } }), /configuration changed/);
	const claimed = await claimWebhookEvent(db, 'event', 'email.received', 1_000);
	assert.equal(claimed.kind, 'claimed');
	assert.equal((await claimWebhookEvent(db, 'event', 'email.received', 2_000)).kind, 'busy');
	const recovered = await claimWebhookEvent(db, 'event', 'email.received', 122_000);
	assert.equal(recovered.kind, 'claimed');
	sqlite.exec("UPDATE webhook_events SET lease=NULL, lease_expires_at=NULL WHERE id='event'");
	assert.equal((await claimWebhookEvent(db, 'event', 'email.received', 123_000)).kind, 'done');
});

test('approval stops when the initiating admin session disappears during provider checks', async () => {
	const { db, env, sqlite } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'review.invalid', 'resend', 'resend'))!;
	const api = mockProviders({ name: domain.name });
	try {
		const approval = await previewApproval(env, domain, owner, { action: 'resend-create' });
		const mock = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes('api.resend.com/api-keys')) sqlite.query('DELETE FROM sessions WHERE id = ?').run(session);
			return mock(input, init);
		}) as typeof fetch;
		await assert.rejects(applyApproval(env, domain, owner, approval.id, session), /planChanged/);
		assert.deepEqual(api.writes(), []);
	} finally { api.restore(); }
});

test('Resend retries a failed attachment without acknowledging or duplicating the mailbox row', async () => {
	const { db, env, sqlite } = fixture();
	const domain = (await addManagedDomain(db, 'resend.invalid', 'resend', 'resend'))!;
	await createAddress(db, { userId: owner, domainId: domain.id, localPart: 'blind' });
	let fail = true;
	env.ATTACHMENTS = {
		put: async () => { if (fail) throw new Error('storage unavailable'); }, delete: async () => {}
	} as unknown as R2Bucket;
	const client = {
		getReceivedEmail: async () => ({ from: 's@outside.invalid', to: ['header@resend.invalid'], subject: 'Hello', text: 'Body', html: null }),
		listReceivedAttachments: async () => [{ id: 'file', filename: 'receipt.txt', content_type: 'text/plain', download_url: 'https://resend.invalid/file' }],
		downloadAttachment: async () => Uint8Array.of(1, 2, 3)
	} as unknown as ResendClient;
	const event = { type: 'email.received', data: { email_id: 'message', to: ['inbound@fixture.resend.app'], received_for: ['blind@resend.invalid'] } };
	const ingress = { ...env, RESEND_FORWARDING_HOST: 'fixture.resend.app' };
	await assert.rejects(handleResendWebhook(event, ingress, client), /storage unavailable/);
	assert.deepEqual(sqlite.query('SELECT id FROM emails').all(), []);
	fail = false;
	await handleResendWebhook(event, ingress, client);
	await handleResendWebhook(event, ingress, client);
	assert.deepEqual(sqlite.query('SELECT to_addr FROM emails').all(), [{ to_addr: 'blind@resend.invalid' }]);
	assert.deepEqual(sqlite.query('SELECT filename FROM email_attachments').all(), [{ filename: 'receipt.txt' }]);
});

test('Resend discovery traverses domain, webhook and API-key pages and refuses a repeating cursor', async () => {
	const before = globalThis.fetch;
	const requests: string[] = [];
	let repeat = false;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		assert.equal(url.hostname, 'api.resend.com');
		assert.equal(url.searchParams.get('limit'), '100');
		requests.push(url.pathname);
		const after = url.searchParams.get('after');
		if (after) assert.equal(after, 'first-page-id');
		return Response.json({ data: [{ id: after && !repeat ? 'second-page-id' : 'first-page-id' }], has_more: !after || repeat });
	}) as typeof fetch;
	try {
		const client = createResendClient('fictional-key');
		for (const method of [client.listDomains, client.listWebhooks, client.listApiKeys]) {
			assert.deepEqual((await method()).map((item) => item.id), ['first-page-id', 'second-page-id']);
		}
		assert.deepEqual(requests, ['/domains', '/domains', '/webhooks', '/webhooks', '/api-keys', '/api-keys']);
		repeat = true;
		await assert.rejects(client.listDomains(), /overlapping list pages/);
	} finally { globalThis.fetch = before; }
});

test('Cloudflare saves the body first, skips a failed attachment and does not duplicate on replay', async () => {
	const { db, env, sqlite } = fixture();
	const domain = (await addManagedDomain(db, 'cloud.invalid', 'cloudflare', 'resend'))!;
	await createAddress(db, { userId: owner, domainId: domain.id, localPart: 'inbox' });
	let attempts = 0;
	env.ATTACHMENTS = { put: async () => {
		assert.deepEqual(sqlite.query('SELECT body_text FROM emails').all(), [{ body_text: 'Regular body\n' }]);
		if (++attempts === 1) throw new Error('fixture R2 failure');
	} } as unknown as R2Bucket;
	const raw = [
		'From: sender@outside.invalid', 'To: inbox@cloud.invalid', 'Subject: Multipart', 'Message-ID: <one@outside.invalid>',
		'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="part"', '',
		'--part', 'Content-Type: text/plain', '', 'Regular body',
		'--part', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="bad.txt"', '', 'Bad file',
		'--part', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename="good.txt"', '', 'Good file', '--part--', ''
	].join('\r\n');
	const smtp = () => ({ from: 'sender@outside.invalid', to: 'inbox@cloud.invalid', headers: new Headers(),
		raw: new Response(raw).body!, setReject: (reason: string) => assert.fail(reason) });
	await handleCloudflareInbound(smtp(), env);
	await handleCloudflareInbound(smtp(), env);
	assert.equal(attempts, 2);
	assert.deepEqual(sqlite.query('SELECT body_text FROM emails').all(), [{ body_text: 'Regular body\n' }]);
	assert.deepEqual(sqlite.query('SELECT filename FROM email_attachments').all(), [{ filename: 'good.txt' }]);
});

test('inbound attachment staging cleans a rejected D1 transaction but preserves uncertain or committed objects', async () => {
	const { db, sqlite } = fixture();
	const domain = (await addManagedDomain(db, 'resend.invalid', 'resend', 'resend'))!;
	const files = [{ filename: 'receipt.txt', type: 'text/plain', bytes: Uint8Array.of(1) }];
	const objects = new Set<string>();
	const bucket = { put: async (key: string) => objects.add(key), delete: async (key: string) => objects.delete(key) } as unknown as R2Bucket;
	const deliver = (database: typeof db, key: string) => insertEmail(database, { userId: owner, direction: 'inbound', from: 's@outside.invalid',
		to: 'inbox@resend.invalid', subject: 'Hello', domainId: domain.id, transport: 'resend',
		inboundDelivery: { key, revision: domain.routing_revision, bucket, files } });
	sqlite.exec(`CREATE TRIGGER reject_attachment BEFORE INSERT ON email_attachments BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
	await assert.rejects(deliver(db, 'rolled-back'), /fixture rollback/);
	assert.equal(objects.size, 0);
	assert.deepEqual(sqlite.query('SELECT id FROM emails').all(), []);
	sqlite.exec('DROP TRIGGER reject_attachment');
	const batch = db.batch.bind(db);
	db.batch = async () => { throw new Error('outcome unknown'); };
	await assert.rejects(deliver(db, 'ambiguous'), /outcome unknown/);
	assert.equal(objects.size, 1);
	db.batch = async (statements) => { await batch(statements); throw new Error('response lost'); };
	const committed = await deliver(db, 'committed');
	assert.equal(objects.size, 2);
	assert.deepEqual(sqlite.query('SELECT email_id FROM email_attachments').all(), [{ email_id: committed }]);
});

test('Resend waits for an accepted send, stores its provider ID and replays without resending', async () => {
	const { db, env, platform, sqlite } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'outgoing.invalid', 'cloudflare', 'resend'))!;
	const from = await createAddress(db, { userId: owner, domainId: domain.id, localPart: 'ada' });
	sqlite.query('UPDATE domains SET outbound_active = 1 WHERE id = ?').run(domain.id);
	const previous = globalThis.fetch;
	let deliveries = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		assert.equal(String(input), 'https://api.resend.com/emails');
		assert.equal(init?.method, 'POST');
		assert.ok(new Headers(init?.headers).get('Idempotency-Key'));
		deliveries++;
		if (init?.signal) throw new Error('fixture: would lose the accepted response to the app deadline');
		await Promise.resolve();
		return Response.json({ id: 'accepted-provider-id' });
	}) as typeof fetch;
	try {
		const compose = { fromAddressId: from.id, to: 'outside@example.invalid', subject: 'Sent', text: 'Accepted body', idempotencyKey: 'fixture-key' };
		const first = await sendAndStore(env, outboundProviderFor(platform), admin, compose);
		const replay = await sendAndStore(env, outboundProviderFor(platform), admin, compose);
		assert.equal(first.providerId, 'accepted-provider-id');
		assert.equal(replay.emailId, first.emailId);
		assert.equal(replay.providerId, first.providerId);
		assert.equal(deliveries, 1);
		assert.deepEqual(sqlite.query('SELECT direction, provider_id, body_text FROM emails').all(), [{ direction: 'outbound', provider_id: first.providerId, body_text: 'Accepted body' }]);
	} finally { globalThis.fetch = previous; }
});

test('Resend sending accepts verified CNAME-only and legacy SPF, but requires each active record', async () => {
	const { db, env } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'outgoing.invalid', 'cloudflare', 'resend'))!;
	const [mx, txt, dkim] = records.map((record) => ({ ...record, status: 'verified' }));
	const first = { ...txt, type: 'CNAME', value: 'sending.provider.invalid' };
	const second = { ...first, name: 'rsend', value: 'return.provider.invalid' };
	const remote = { id: 'provider-domain', name: domain.name, created_at: '', region: 'us-east-1', status: 'verified',
		capabilities: { sending: 'enabled', receiving: 'disabled' }, records: [first, dkim] } satisfies ResendDomain;
	const upstream = mockProviders({ name: domain.name, resend: remote });
	try {
		for (const [list, state] of [
			[[first, dkim], 'done'], [[first, second, dkim], 'done'], [[first, { ...second, status: 'pending' }, dkim], 'dns'],
			[[mx, txt, dkim], 'done'], [[mx, { ...txt, status: 'pending' }, dkim], 'dns'], [[txt, dkim], 'dns']
		] as const) {
			remote.records = [...list];
			const view = await setupView(env, domain);
			assert.equal(view.outbound.state, state);
			assert.equal(view.operations.some((op) => op.action === 'activate-outbound'), state === 'done');
		}
	} finally { upstream.restore(); }
});

test('concurrent inspections cannot replace either reference pinned by the first successful check', async () => {
	const { db, env } = fixture();
	resendEnv(env);
	const domain = (await addManagedDomain(db, 'mail.invalid', 'resend', 'resend'))!;
	const previous = globalThis.fetch;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const mx = { record: 'MX', name: domain.name, value: 'mx.mail.invalid', type: 'MX', priority: 10, ttl: 'Auto', status: 'verified' };
	let inspected = 0;
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		if (url.hostname === 'cloudflare-dns.com') return Response.json({ Status: 0, Answer: url.searchParams.get('type') === 'MX' ? [{ name: domain.name, data: '10 mx.mail.invalid.', type: 15 }] : [] });
		if (url.pathname === '/domains') {
			const id = ++inspected === 1 ? 'old-account' : 'new-account';
			if (id === 'old-account') { started.resolve(); await release.promise; }
			return Response.json({ data: [{ id, name: domain.name }], has_more: false });
		}
		if (url.pathname.startsWith('/domains/')) return Response.json({ id: url.pathname.split('/').at(-1), name: domain.name,
			capabilities: { sending: 'enabled', receiving: 'enabled' }, records: [...records.map((r) => ({ ...r, status: 'verified' })), mx] });
		if (url.pathname === '/api-keys') return Response.json({ data: [], has_more: false });
	if (url.pathname === '/webhooks') return Response.json({ data: [{ id: 'fixture-webhook', endpoint: `${appUrl}/api/webhooks/resend`, status: 'enabled', events: ['email.received'] }], has_more: false });
		throw new Error(`Unexpected fixture request: ${url.pathname}`);
	}) as typeof fetch;
	try {
		const inspect = { intent: 'inspect', domainId: domain.id };
		const stale = route(env, inspect);
		await started.promise;
		assert.equal((await route(env, inspect)).status, 200);
		release.resolve();
		assert.equal((await stale).status, 409);
		const fresh = (await getDomain(db, domain.id))!;
		assert.deepEqual([fresh.inbound_ref, fresh.outbound_ref, fresh.routing_revision], ['new-account', 'new-account', domain.routing_revision]);
	} finally { release.resolve(); globalThis.fetch = previous; }
});

test('legacy inbound adoption reviews the outbound pin, rejects default drift and preserves an existing pin', async () => {
	const { db, env, sqlite } = fixture();
	resendEnv(env);
	sqlite.exec(`INSERT INTO domains(id, name, receiving_enabled) VALUES ('provider-legacy', 'legacy.invalid', 1)`);
	const domain = (await getDomain(db, 'provider-legacy'))!;
	const options = { name: domain.name, mx: ['10 mx.resend.invalid.'], resend: { id: domain.id, name: domain.name, created_at: '', region: 'us-east-1', status: 'verified',
		capabilities: { sending: 'disabled', receiving: 'enabled' }, records: [{ record: 'MX', name: domain.name, value: 'mx.resend.invalid', type: 'MX', priority: 10, ttl: 'Auto', status: 'verified' }] } satisfies ResendDomain };
	const upstream = mockProviders(options);
	try {
		const action = { action: 'adopt-legacy' } as const;
		const initial = await previewApproval(env, domain, owner, action);
		assert.equal(initial.operation.pinOutbound, 'resend');
		env.EMAIL_PROVIDER = 'cloudflare';
		await assert.rejects(applyApproval(env, domain, owner, initial.id, session), /planChanged/);
		assert.equal((await getDomain(db, domain.id))?.outbound_provider, null);
		const review = await previewApproval(env, domain, owner, action);
		assert.equal(review.operation.pinOutbound, 'cloudflare');
		await applyApproval(env, domain, owner, review.id, session);
		assert.equal((await getDomain(db, domain.id))?.outbound_provider, 'cloudflare');
		sqlite.query('UPDATE domains SET inbound_provider_kind = NULL, outbound_ref = ? WHERE id = ?').run('existing-outbound', domain.id);
		const partiallyPinned = (await getDomain(db, domain.id))!;
		assert.equal((await previewApproval(env, partiallyPinned, owner, action)).operation.pinOutbound, undefined);
		const switched = await previewApproval(env, partiallyPinned, owner, { action: 'switch-inbound', direction: 'inbound', provider: 'resend' });
		assert.equal(switched.operation.pinOutbound, undefined);
		await applyApproval(env, partiallyPinned, owner, switched.id, session);
		assert.equal((await getDomain(db, domain.id))?.outbound_ref, 'existing-outbound');
	} finally { upstream.restore(); }
});

test('catch-all, import and recheck recover expired leases and protect live and uncertain leases', async () => {
	const { db, env, sqlite } = fixture();
	const managed = (await addManagedDomain(db, 'managed.invalid', 'cloudflare', 'resend'))!;
	sqlite.exec(`INSERT INTO domains(id, name) VALUES ('legacy-resend', 'legacy.invalid')`);
	const lease = sqlite.query(`INSERT INTO domain_approvals(id, domain_id, admin_id, plan, fingerprint, state, expires_at) VALUES (?, ?, ?, '{}', '', 'running', ?)`);
	lease.run('managed', managed.id, owner, Date.now() + 60_000);
	lease.run('legacy', 'legacy-resend', owner, Date.now() - 2_000);
	const upstream = mockProviders({ name: managed.name });
	try {
		const recheck = { intent: 'inspect', domainId: managed.id };
		assert.equal(await setCatchallUser(db, managed.id, owner), false);
		assert.equal((await route(env, recheck)).status, 409);
		const legacy = await previewLegacyDomains(env);
		assert.deepEqual(await importLegacyDomains(env, legacy), { applied: [], skipped: ['legacy.invalid'] });
		assert.deepEqual(sqlite.query('SELECT id,state FROM domain_approvals ORDER BY id').all(), [{ id: 'legacy', state: 'uncertain' }, { id: 'managed', state: 'running' }]);
		sqlite.query('UPDATE domain_approvals SET expires_at = ?').run(Date.now() - 60_000);
		assert.equal((await route(env, recheck)).status, 200);
		assert.equal(await setCatchallUser(db, managed.id, owner), true);
		assert.ok((await getDomain(db, managed.id))?.synced_at);
		assert.deepEqual(await importLegacyDomains(env, legacy), { applied: ['legacy.invalid'], skipped: [] });
	} finally { upstream.restore(); }
});

test('approval expiration is checked by D1 when claiming, after lease recovery and queued work', async () => {
	const { db, env, sqlite } = fixture();
	const domain = (await addManagedDomain(db, 'managed.invalid', 'cloudflare', 'resend'))!;
	const approval = await previewApproval(env, domain, owner, { action: 'disconnect' });
	const prepare = db.prepare.bind(db);
	let recovered = false;
	let claimed = false;
	db.prepare = (sql) => {
		const statement = prepare(sql);
		if (sql.includes("SET state = 'uncertain', expires_at = expires_at +")) recovered = true;
		if (sql.includes("SET state = 'running'")) {
			assert.ok(recovered);
			const run = statement.run.bind(statement);
			statement.run = async () => {
				claimed = true;
				sqlite.query(`UPDATE domain_approvals SET expires_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) - 1 WHERE id = ?`).run(approval.id);
				return run();
			};
		}
		return statement;
	};
	await assert.rejects(applyApproval(env, domain, owner, approval.id, session), /planChanged/);
	assert.ok(claimed);
	assert.equal((await getDomain(db, domain.id))?.disconnected_at, null);
});

test('an outbound-only manual switch does not claim verified sending or invent an inbound conflict', async () => {
	const { db, env } = fixture();
	resendEnv(env);
	const name = 'switch.invalid';
	const domain = (await addManagedDomain(db, name, 'resend', 'cloudflare'))!;
	const api = mockProviders({ name, mx: ['10 inbound.resend.invalid.'], resend: {
		id: 'target', name, region: 'us-east-1', created_at: '', status: 'verified', capabilities: { sending: 'enabled' }, records: []
	} });
	try {
		const view = await setupView(env, domain, { direction: 'outbound', provider: 'resend' });
		assert.notEqual(view.inbound.state, 'conflict');
		assert.equal(view.outbound.state, 'manual');
		const approval = await previewApproval(env, domain, owner, { action: 'switch-outbound', direction: 'outbound', provider: 'resend' });
		assert.equal(approval.operation.resource, 'target');
		assert.equal(approval.operation.verified, false);
		await applyApproval(env, domain, owner, approval.id, session);
		const updated = (await getDomain(db, domain.id))!;
		assert.equal(updated.outbound_provider, 'resend');
		assert.equal(updated.sending_enabled, false);
		assert.equal(updated.outbound_active, 1);
	} finally { api.restore(); }
});
