import type { EmailProviderKind } from '$lib/types';
import { configuredProviderKind } from './context';
import { legacyInboundProvider, legacyOutboundProvider, listDomains } from './domains';
import { parseMailDomains } from './email-provider';
import { normalizeHostname } from './domain-hostname';
import { activeApproval, recoverExpiredApprovals } from './domain-approval-leases';

export async function previewLegacyDomains(env: App.Platform['env']) {
	const domains = await listDomains(env.DB, true);
	const configured = configuredProviderKind({ env } as App.Platform);
	const rows = domains.filter((domain) => !domain.inbound_provider && !domain.disconnected_at).map((domain) => {
		const inbound = legacyInboundProvider(domain);
		const outbound = legacyOutboundProvider(configured, domain);
		const conflict = outbound === 'cloudflare' || !!domain.outbound_provider;
		return {
			id: domain.id, name: domain.name, revision: domain.routing_revision, inbound, outbound,
			inboundRef: domain.id, outboundRef: inbound === outbound ? domain.id : null, conflict
		};
	});
	const discovery = parseMailDomains(env.CLOUDFLARE_MAIL_DOMAINS)
		.filter((name) => !domains.some((domain) => domain.name === name))
		.map((name) => ({ name, eligible: configured === 'cloudflare' && normalizeHostname(name) === name }));
	return { rows, discovery };
}

export async function importLegacyDomains(env: App.Platform['env'], preview: Awaited<ReturnType<typeof previewLegacyDomains>>) {
	const current = await previewLegacyDomains(env);
	if (JSON.stringify(preview) !== JSON.stringify(current)) return null;
	await recoverExpiredApprovals(env.DB);
	const reviewed = current.rows.filter((row) => !row.conflict);
	const names = reviewed.map((row) => row.name);
	const statements = reviewed.map((row) => env.DB.prepare(`UPDATE domains
		SET inbound_provider_kind = ?, outbound_provider_kind = ?, inbound_ref = ?, outbound_ref = ?, outbound_active = 1,
		 routing_revision = routing_revision + 1
		WHERE id = ? AND routing_revision = ? AND inbound_provider_kind IS NULL AND disconnected_at IS NULL
		AND NOT EXISTS (SELECT 1 FROM domain_approvals WHERE domain_id = domains.id AND ${activeApproval})`)
		.bind(row.inbound, row.outbound, row.inboundRef, row.outboundRef, row.id, row.revision));
	for (const { name, eligible } of current.discovery) {
		if (!eligible) continue;
		names.push(name);
		const kind: EmailProviderKind = 'cloudflare';
		statements.push(env.DB.prepare(`INSERT INTO domains (id, name, inbound_provider_kind, outbound_provider_kind)
			VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).bind(name, name, kind, kind));
	}
	const results = statements.length ? await env.DB.batch(statements) : [];
	return { applied: names.filter((_, i) => results[i].meta.changes), skipped: names.filter((_, i) => !results[i].meta.changes) };
}
