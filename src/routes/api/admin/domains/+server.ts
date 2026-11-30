import { json, type RequestHandler } from '@sveltejs/kit';
import { z } from 'zod';
import { getUserById } from '$lib/server/auth';
import { applyApproval, DomainSetupError, previewApproval, setupActions, setupView } from '$lib/server/domain-approvals';
import { normalizeHostname } from '$lib/server/domain-hostname';
import { importLegacyDomains, previewLegacyDomains } from '$lib/server/domain-import';
import { activeApproval, recoverExpiredApprovals } from '$lib/server/domain-approval-leases';
import { addManagedDomain, getDomain, getDomainByName, setCatchallUser, setDomainReceivesMail } from '$lib/server/domains';
import { providerKinds } from '$lib/server/email-provider';

const provider = z.enum(providerKinds);
const change = z.object({ direction: z.enum(['inbound', 'outbound']), provider }).strict();
const domainId = z.string().min(1).max(253);
const input = z.discriminatedUnion('intent', [
	z.object({ intent: z.literal('inspect'), domainId, change: change.optional() }).strict(),
	z.object({ intent: z.literal('discover'), name: z.string().max(254), inbound: provider, outbound: provider.optional() }).strict(),
	z.object({ intent: z.literal('add'), name: z.string().max(254), inbound: provider, outbound: provider.optional() }).strict(),
	z.object({ intent: z.literal('preview'), domainId, action: z.enum(setupActions), direction: z.enum(['inbound', 'outbound']).optional(), provider: provider.optional() }).strict(),
	z.object({ intent: z.literal('approve'), domainId, approvalId: z.string().uuid() }).strict(),
	z.object({ intent: z.literal('catchall'), domainId, userId: z.string().uuid().nullable() }).strict(),
	z.object({ intent: z.literal('receiving'), domainId, receivesMail: z.boolean() }).strict(),
	z.object({ intent: z.literal('preview-import') }).strict(),
	z.object({ intent: z.literal('import'), preview: z.object({
		rows: z.array(z.object({ id: domainId, name: domainId, revision: z.number().int(), inbound: provider, outbound: provider,
			inboundRef: z.string(), outboundRef: z.string().nullable(), conflict: z.boolean() }).strict()),
		discovery: z.array(z.object({ name: z.string(), eligible: z.boolean() }).strict())
	}).strict() }).strict()
]);

export const POST: RequestHandler = async ({ platform, locals, request, url }) => {
	const env = platform?.env;
	if (!locals.user?.is_admin || locals.authMethod !== 'session' || request.headers.get('origin') !== url.origin) {
		return json({ error: 'forbidden' }, { status: 403 });
	}
	if (!env?.DB) return json({ error: 'unavailable' }, { status: 503 });
	if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return json({ error: 'invalidRequest' }, { status: 400 });
	const text = await request.text();
	if (text.length > 128_000) return json({ error: 'invalidRequest' }, { status: 413 });
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { return json({ error: 'invalidRequest' }, { status: 400 }); }
	const parsed = input.safeParse(raw);
	if (!parsed.success) return json({ error: 'invalidRequest' }, { status: 400 });
	const data = parsed.data;
	const db = env.DB;
	try {
		if (data.intent === 'preview-import') return json({ preview: await previewLegacyDomains(env) });
		if (data.intent === 'import') {
			const imported = await importLegacyDomains(env, data.preview);
			return imported ? json({ imported }) : json({ error: 'planChanged' }, { status: 409 });
		}
		if (data.intent === 'add' || data.intent === 'discover') {
			const name = normalizeHostname(data.name);
			if (!name) return json({ error: 'invalidHostname' }, { status: 400 });
			if (data.intent === 'add') {
				const domain = await addManagedDomain(db, name, data.inbound, data.outbound ?? data.inbound);
				return domain ? json({ domain }, { status: 201 }) : json({ error: 'duplicateHostname' }, { status: 409 });
			}
			if (await getDomainByName(db, name)) return json({ error: 'duplicateHostname' }, { status: 409 });
			const view = await setupView(env, { id: '', name, status: 'pending', region: null, sending_enabled: false,
				receiving_enabled: false, catchall_user_id: null, created_at: '', synced_at: null, inbound_provider: data.inbound,
				outbound_provider: data.outbound ?? data.inbound, inbound_ref: null, outbound_ref: null,
				disconnected_at: null, routing_revision: 0, outbound_active: 0 });
			return json({ view: { ...view, operations: [] } });
		}
		if (!('domainId' in data)) return json({ error: 'invalidRequest' }, { status: 400 });
		const domain = await getDomain(db, data.domainId);
		if (!domain) return json({ error: 'domainMissing' }, { status: 404 });
		switch (data.intent) {
			case 'inspect': {
				const view = await setupView(env, domain, data.change);
				if (!data.change && !domain.disconnected_at) {
					await recoverExpiredApprovals(db, domain.id);
					const synced = await db.prepare(`UPDATE domains SET
						receiving_enabled = MAX(receiving_enabled, ?), sending_enabled = MAX(sending_enabled, ?),
						inbound_ref = CASE WHEN ? AND inbound_provider_kind IS NOT NULL THEN ? ELSE inbound_ref END,
						outbound_ref = CASE WHEN ? AND outbound_provider_kind IS NOT NULL THEN ? ELSE outbound_ref END, synced_at = datetime('now')
						WHERE id = ? AND routing_revision = ? AND disconnected_at IS NULL AND inbound_ref IS ? AND outbound_ref IS ?
						AND NOT EXISTS (SELECT 1 FROM domain_approvals WHERE domain_id = domains.id AND ${activeApproval})`)
						.bind(Number(view.inbound.state === 'done'), Number(view.outbound.state === 'done'), Number(view.inbound.state === 'done'), view.inbound.reference,
							Number(view.outbound.state === 'done'), view.outbound.reference, domain.id, domain.routing_revision, domain.inbound_ref, domain.outbound_ref).run();
					if (!synced.meta.changes) return json({ error: 'planChanged' }, { status: 409 });
				}
				return json({ view });
			}
			case 'preview': {
				const { action, direction, provider } = data;
				if ((provider && !direction) || (action === 'add-dns' && !direction) ||
					(action === 'switch-inbound' && (direction !== 'inbound' || !provider)) ||
					(action === 'switch-outbound' && (direction !== 'outbound' || !provider))) {
					return json({ error: 'invalidRequest' }, { status: 400 });
				}
				return json({ approval: await previewApproval(env, domain, locals.user.id, { action, direction, provider }) });
			}
			case 'approve':
				if (!locals.currentSessionId) return json({ error: 'forbidden' }, { status: 403 });
				await applyApproval(env, domain, locals.user.id, data.approvalId, locals.currentSessionId);
				return json({ ok: true });
			case 'catchall':
				if (domain.disconnected_at || data.userId && !await getUserById(db, data.userId)) return json({ error: 'invalidRequest' }, { status: 400 });
				if (!await setCatchallUser(db, domain.id, data.userId)) return json({ error: 'planChanged' }, { status: 409 });
				return json({ ok: true });
			case 'receiving':
				if (domain.disconnected_at) return json({ error: 'invalidRequest' }, { status: 400 });
				if (!await setDomainReceivesMail(db, domain.id, data.receivesMail)) return json({ error: 'planChanged' }, { status: 409 });
				return json({ ok: true });
		}
	} catch (error) {
		if (error instanceof DomainSetupError) return json({ error: error.code }, { status: error.status });
		return json({ error: 'unavailable' }, { status: 503 });
	}
};
