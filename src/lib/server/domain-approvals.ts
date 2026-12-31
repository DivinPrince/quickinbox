import type { Direction, SetupAction, SetupInspection, SetupOperation } from '$lib/domain-setup';
import type { EmailProviderKind } from '$lib/types';
import { cloudflareRequest } from './cloudflare-domain-setup';
import { currentProvider, inspectDomain } from './domain-inspection';
import { getDomain, type ManagedDomain } from './domains';
import { createNightmailClient } from './nightmail';
import { createResendClient } from './resend';
import { activeApproval, approvalClock, approvalLeaseReconciliationMs, recoverExpiredApprovals } from './domain-approval-leases';

type Selection = { action: SetupAction; direction?: Direction; provider?: EmailProviderKind };
type ApprovalPlan = { selection: Selection; operation: SetupOperation; revision: number; name: string };
type ApprovalRow = { plan: string; fingerprint: string; state: string; expires_at: number };

export class DomainSetupError extends Error {
	constructor(readonly status: number, readonly code: string) { super(code); }
}

export const setupActions = [
	'resend-create', 'resend-enable', 'resend-verify', 'nightmail-create', 'nightmail-verify', 'nightmail-receive', 'cf-enable', 'add-dns',
	'activate-outbound', 'activate-outbound-manual', 'switch-inbound', 'switch-outbound', 'adopt-legacy', 'disconnect', 'reconnect'
] as const satisfies readonly SetupAction[];

const runtimeConfigured = (env: App.Platform['env'], provider: EmailProviderKind) =>
	Boolean(provider === 'resend' ? env.RESEND_API_KEY : provider === 'nightmail' ? env.NIGHTMAIL_API_KEY : env.EMAIL);

export async function setupView(env: App.Platform['env'], domain: ManagedDomain, change?: { direction: Direction; provider: EmailProviderKind }): Promise<SetupInspection> {
	const view = await inspectDomain(env, domain, change);
	const pinOutbound = !domain.inbound_provider && !domain.outbound_provider ? currentProvider(env, domain, 'outbound') : undefined;
	if (domain.disconnected_at) {
		view.operations = change ? [] : [{ action: 'reconnect', current: [], proposed: [`${domain.name}`] }];
		return view;
	}
	if (change) {
		if (change.direction === 'inbound') view.operations = view.operations.filter((operation) => !['cf-enable', 'add-dns'].includes(operation.action));
		const step = view[change.direction];
		const previousProvider = currentProvider(env, domain, change.direction);
		const manualSending = change.direction === 'outbound' && change.provider !== 'nightmail' &&
			['permission', 'manual'].includes(step.state) && runtimeConfigured(env, change.provider);
		if ((previousProvider !== change.provider || change.direction === 'inbound' && !domain.inbound_provider) && (step.state === 'done' && step.reference || manualSending)) {
			view.operations.push({ action: change.direction === 'inbound' ? 'switch-inbound' : 'switch-outbound', direction: change.direction,
				provider: change.provider, previousProvider, ...(change.direction === 'inbound' && pinOutbound ? { pinOutbound } : {}),
				resource: step.reference ?? undefined, verified: step.state === 'done', current: step.current, proposed: step.proposed, records: step.records });
		}
	} else {
		view.operations.push({ action: 'disconnect', current: [currentProvider(env, domain, 'inbound'), currentProvider(env, domain, 'outbound')], proposed: [] });
		if (!domain.inbound_provider && view.inbound.state === 'done' && view.inbound.reference) {
			view.operations.push({ action: 'adopt-legacy', direction: 'inbound', provider: view.inbound.provider, ...(pinOutbound ? { pinOutbound } : {}),
				resource: view.inbound.reference, current: view.inbound.current, proposed: view.inbound.proposed, records: view.inbound.records });
		}
		if (domain.outbound_provider && !domain.outbound_active && view.outbound.state === 'done' && view.outbound.reference) {
			view.operations.push({ action: 'activate-outbound', direction: 'outbound', provider: view.outbound.provider,
				resource: view.outbound.reference, current: [], proposed: view.outbound.proposed, records: view.outbound.records });
		} else if (domain.outbound_provider && domain.outbound_provider !== 'nightmail' && !domain.outbound_active &&
			(view.outbound.state === 'permission' || view.outbound.state === 'manual') && runtimeConfigured(env, domain.outbound_provider) &&
			!view.operations.some((op) => ['resend-create', 'resend-enable'].includes(op.action))) {
			view.operations.push({ action: 'activate-outbound-manual', direction: 'outbound', provider: domain.outbound_provider,
				...(view.outbound.reference ? { resource: view.outbound.reference } : {}), current: [], proposed: [], records: view.outbound.records });
		}
	}
	return view;
}

async function fingerprint(plan: ApprovalPlan, env: App.Platform['env']) {
	const op = plan.operation;
	const key = op.action.startsWith('resend-') ? env.RESEND_SETUP_API_KEY :
		op.action.startsWith('nightmail-') ? env.NIGHTMAIL_SETUP_API_KEY :
			op.action.startsWith('cf-') || op.action === 'add-dns' ? env.CLOUDFLARE_SETUP_API_TOKEN :
				op.provider === 'resend' ? env.RESEND_API_KEY : op.provider === 'nightmail' ? env.NIGHTMAIL_API_KEY : undefined;
	const input = JSON.stringify([plan, key ?? null, env.CLOUDFLARE_SETUP_WORKER ?? null, env.CF_VERSION_METADATA?.id ?? null,
		env.APP_URL ?? null, env.RESEND_RECEIVING_API_KEY ?? null]);
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function selectPlan(env: App.Platform['env'], domain: ManagedDomain, selection: Selection): Promise<ApprovalPlan> {
	let operations: SetupOperation[];
	if (selection.action === 'disconnect' || selection.action === 'reconnect') {
		operations = domain.disconnected_at ? [{ action: 'reconnect', current: [], proposed: [domain.name] }] :
			[{ action: 'disconnect', current: [currentProvider(env, domain, 'inbound'), currentProvider(env, domain, 'outbound')], proposed: [] }];
	} else {
		const change = selection.provider && selection.direction ? { direction: selection.direction, provider: selection.provider } : undefined;
		operations = (await setupView(env, domain, change)).operations;
	}
	const operation = operations.find((op) => op.action === selection.action &&
		(selection.action !== 'add-dns' || selection.direction === op.direction));
	if (!operation) throw new DomainSetupError(409, 'planChanged');
	return { selection, operation, revision: domain.routing_revision, name: domain.name };
}

export async function previewApproval(env: App.Platform['env'], domain: ManagedDomain, adminId: string, selection: Selection, now = Date.now()) {
	await recoverExpiredApprovals(env.DB, domain.id);
	if (await env.DB.prepare(`SELECT 1 FROM domain_approvals WHERE domain_id = ? AND state = 'uncertain' AND expires_at > ?`).bind(domain.id, now).first()) {
		throw new DomainSetupError(409, 'applyFailed');
	}
	const plan = await selectPlan(env, domain, selection);
	const id = crypto.randomUUID();
	const expires = now + 5 * 60_000;
	await env.DB.batch([
		env.DB.prepare('DELETE FROM domain_approvals WHERE state = ? AND expires_at <= ?').bind('pending', now),
		env.DB.prepare(`INSERT INTO domain_approvals (id, domain_id, admin_id, plan, fingerprint, expires_at)
			VALUES (?, ?, ?, ?, ?, ?)`).bind(id, domain.id, adminId, JSON.stringify(plan), await fingerprint(plan, env), expires)
	]);
	return { id, expires, operation: plan.operation, name: plan.name };
}

export async function applyApproval(env: App.Platform['env'], domain: ManagedDomain, adminId: string, id: string, sessionId: string) {
	const db = env.DB;
	const row = await db.prepare('SELECT plan, fingerprint, state, expires_at FROM domain_approvals WHERE id = ? AND domain_id = ? AND admin_id = ?')
		.bind(id, domain.id, adminId).first<ApprovalRow>();
	if (!row) throw new DomainSetupError(404, 'approvalMissing');
	if (row.state === 'applied') return;
	if (row.state !== 'pending') throw new DomainSetupError(409, 'planChanged');
	const saved = JSON.parse(row.plan) as ApprovalPlan;
	const stillAuthorized = `EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.id = ? AND u.id = ? AND s.device_platform IS NULL AND datetime(s.expires_at) > datetime('now')
		AND u.is_admin = 1 AND u.must_change_password = 0)`;
	await recoverExpiredApprovals(db, domain.id);
	const now = Date.now();
	const locked = await db.prepare(`UPDATE domain_approvals SET state = 'running', approved_at = datetime('now'), expires_at = ${approvalClock} + 180000
		WHERE id = ? AND state = 'pending' AND expires_at > ${approvalClock}
		 AND EXISTS (SELECT 1 FROM domains WHERE id = ? AND routing_revision = ?)
		 AND ${stillAuthorized}
		AND NOT EXISTS (SELECT 1 FROM domain_approvals WHERE domain_id = ? AND ${activeApproval})`)
		.bind(id, domain.id, saved.revision, sessionId, adminId, domain.id);
	if (!(await locked.run()).meta.changes) throw new DomainSetupError(409, 'planChanged');

	let dispatched = false;
	try {
		const current = await getDomain(db, domain.id);
		if (!current) throw new DomainSetupError(409, 'planChanged');
		const plan = await selectPlan(env, current, saved.selection);
		if (await fingerprint(plan, env) !== row.fingerprint || Date.now() >= now + 120_000) throw new DomainSetupError(409, 'planChanged');
		const op = saved.operation;
		const guard = `EXISTS (SELECT 1 FROM domain_approvals WHERE id = ? AND state = 'running' AND expires_at > ?)`;
		const checked = await db.prepare(`SELECT 1 FROM domains WHERE id = ? AND routing_revision = ? AND ${guard} AND ${stillAuthorized}`)
			.bind(current.id, saved.revision, id, Date.now() + 15_000, sessionId, adminId).first();
		if (!checked) throw new DomainSetupError(409, 'planChanged');
		const token = env.CLOUDFLARE_SETUP_API_TOKEN!;
		const client = () => createResendClient(env.RESEND_SETUP_API_KEY!);
		const nightmail = () => createNightmailClient(env.NIGHTMAIL_SETUP_API_KEY!);
		const applied = db.prepare(`UPDATE domain_approvals SET state = 'applied' WHERE id = ? AND state = 'running'`).bind(id);
		switch (op.action) {
			case 'resend-create': {
				dispatched = true;
				const created = await client().createDomain(current.name, op.capabilities!);
				if (created.name?.toLowerCase() !== current.name || !created.id) throw new Error('Resend returned a different domain');
				break;
			}
			case 'resend-enable':
				dispatched = true;
				await client().enableDomainCapabilities(op.resource!, op.capabilities!);
				break;
			case 'resend-verify':
				dispatched = true;
				await client().verifyDomain(op.resource!);
				break;
			case 'nightmail-create': {
				dispatched = true;
				const created = await nightmail().createDomain(current.name);
				if (!created.operationId && (created.name?.toLowerCase() !== current.name || !created.id)) throw new Error('Nightmail returned a different domain');
				break;
			}
			case 'nightmail-verify':
				dispatched = true;
				await nightmail().verifyDomain(op.resource!);
				break;
			case 'nightmail-receive': {
				dispatched = true;
				const api = nightmail();
				if (op.receiving!.host) await api.chooseReceivingHost(op.resource!, op.receiving!.host);
				if (op.receiving!.enable) await api.enableInboundDomain(op.resource!);
				break;
			}
			case 'cf-enable':
				dispatched = true;
				await cloudflareRequest(token, `/zones/${op.zone}/email/routing/dns`, 'POST', { name: current.name });
				break;
			case 'add-dns':
				dispatched = true;
				await cloudflareRequest(token, `/zones/${op.zone}/dns_records/batch`, 'POST', {
					posts: op.records!.map((r) => ({ name: r.name, type: r.type, content: r.value,
						ttl: r.ttl === 'Auto' || r.ttl == null ? 1 : Number(r.ttl), ...(r.priority != null ? { priority: r.priority } : {}) }))
				});
				break;
			case 'activate-outbound':
			case 'activate-outbound-manual':
			case 'switch-outbound':
			case 'switch-inbound':
			case 'adopt-legacy':
			case 'disconnect':
			case 'reconnect': {
				const pinOutbound = op.pinOutbound;
				const change = op.action === 'disconnect' ? `disconnected_at = datetime('now')` :
					op.action === 'reconnect' ? `disconnected_at = NULL` : op.direction === 'inbound' ?
						`inbound_provider_kind = ?, inbound_ref = ?, receiving_enabled = 1${pinOutbound ? ', outbound_provider_kind = ?, outbound_active = 1' : ''}` :
						`outbound_provider_kind = ?, outbound_ref = ?, outbound_active = 1, sending_enabled = ${op.action === 'activate-outbound' || op.verified ? 1 : 0}`;
				const bindings = op.direction ? [op.provider!, op.resource ?? null] : [];
				if (pinOutbound) bindings.push(pinOutbound);
				const [result] = await db.batch([
					db.prepare(`UPDATE domains SET ${change}, routing_revision = routing_revision + 1
						WHERE id = ? AND routing_revision = ? AND ${guard} AND ${stillAuthorized}`)
						.bind(...bindings, current.id, saved.revision, id, Date.now(), sessionId, adminId),
					db.prepare(`UPDATE domain_approvals SET state = CASE WHEN changes() = 1 THEN 'applied' ELSE 'failed' END WHERE id = ? AND state = 'running'`).bind(id)
				]);
				if (!result.meta.changes) throw new DomainSetupError(409, 'planChanged');
				return;
			}
		}
		if (!(await applied.run()).meta.changes) throw new Error('Approval lease no longer current');
	} catch (error) {
		await db.prepare(`UPDATE domain_approvals SET state = ?, expires_at = ? WHERE id = ? AND state = 'running'`)
			.bind(dispatched ? 'uncertain' : 'failed', Date.now() + (dispatched ? approvalLeaseReconciliationMs : 0), id).run();
		if (error instanceof DomainSetupError) throw error;
		throw new DomainSetupError(502, 'applyFailed');
	}
}
