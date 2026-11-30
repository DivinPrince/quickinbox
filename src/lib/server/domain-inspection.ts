import type { Direction, DnsRecord, SetupInspection, SetupOperation, SetupStep } from '$lib/domain-setup';
import type { EmailProviderKind } from '$lib/types';
import { inspectCloudflareRouting, inspectCloudflareSending, findCloudflareZone, missingCloudflareRecords, permissionsForZone, CloudflareSetupError } from './cloudflare-domain-setup';
import { legacyOutboundFor } from './context';
import { describeMx, dnsRecord, inspectDns, recordKey } from './domain-dns';
import { legacyInboundProvider, type ManagedDomain } from './domains';
import { createNightmailClient, NightmailError } from './nightmail';
import { createResendClient, ResendError } from './resend';

type Zone = NonNullable<Awaited<ReturnType<typeof findCloudflareZone>>>;
type Dns = Awaited<ReturnType<typeof inspectDns>>;
const denied = (error: unknown) => (error instanceof ResendError || error instanceof CloudflareSetupError || error instanceof NightmailError) && (error.status === 401 || error.status === 403);
const manualReason = { resend: ['resendManualIn', 'resendManualOut'], cloudflare: ['cfManualIn', 'cfManualOut'], nightmail: ['nightmailManualIn', 'nightmailManualOut'] } as const;
const consoleUrl = {
	resend: ['https://resend.com/domains', 'https://resend.com/domains'],
	cloudflare: ['https://dash.cloudflare.com/?to=/:account/email-service/routing', 'https://dash.cloudflare.com/?to=/:account/email-service/sending'],
	nightmail: ['https://nightmail.dev', 'https://nightmail.dev']
} as const;
const reference = (zone: Zone, id: string) => `${zone.account.id}/${zone.id}/${id}`;

export function currentProvider(env: App.Platform['env'], domain: ManagedDomain, direction: Direction): EmailProviderKind {
	return direction === 'inbound' ? domain.inbound_provider ?? legacyInboundProvider(domain) :
		domain.outbound_provider ?? legacyOutboundFor({ env } as App.Platform, domain);
}

function mxMatches(current: DnsRecord[], target: DnsRecord[]) {
	return current.length > 0 && target.length === current.length && current.every((record) => target.some((wanted) => recordKey(wanted) === recordKey(record)));
}

export async function inspectDomain(env: App.Platform['env'], domain: ManagedDomain, change?: { direction: Direction; provider: EmailProviderKind }): Promise<SetupInspection> {
	const name = domain.name;
	const inbound = change?.direction === 'inbound' ? change.provider : currentProvider(env, domain, 'inbound');
	const outbound = change?.direction === 'outbound' ? change.provider : currentProvider(env, domain, 'outbound');
	const dns = await inspectDns(name);
	const zone = await findCloudflareZone(env, dns.authority).catch(() => null);
	const scopes = zone ? await permissionsForZone(env, zone) : [];
	const operations: SetupOperation[] = [];
	const appUrl = env.APP_URL?.replace(/\/$/, '');
	const webhook = appUrl ? `${appUrl}/api/webhooks/resend` : null;
	const nightmailWebhook = appUrl ? `${appUrl}/api/webhooks/nightmail` : null;
	const result: SetupInspection = {
		name, authority: dns.authority, operations,
		inbound: {
			provider: inbound, state: 'manual', reason: manualReason[inbound][0], records: [],
			current: dns.mx ? describeMx(dns.mx) : [], proposed: [], url: consoleUrl[inbound][0], reference: null
		},
		outbound: {
			provider: outbound, state: 'manual', reason: manualReason[outbound][1], records: [], current: [], proposed: [],
			url: consoleUrl[outbound][1], reference: null
		}
	};
	result.inbound.proposed = inbound === 'resend' ? ['Resend → ' + (webhook ?? '/api/webhooks/resend')] :
		inbound === 'nightmail' ? ['Nightmail → ' + (nightmailWebhook ?? '/api/webhooks/nightmail')] :
		['Cloudflare Email Routing → ' + (env.CLOUDFLARE_SETUP_WORKER ?? 'Quickinbox Worker')];
	const relevant = (direction: Direction) => !change || change.direction === direction;
	const allowWrites = !domain.disconnected_at;
	const cfDNS = async (records: DnsRecord[]) => zone && records.length ? missingCloudflareRecords(env, zone, records) : null;
	const addDNSOperation = async (step: SetupStep, direction: Direction) => {
		if (!zone || !step.records.length || step.state === 'conflict' || (!relevant(direction) || !allowWrites)) return;
		const usable = step.records.filter((r) => !r.name.startsWith('_dmarc.') && (direction !== 'outbound' || r.type !== 'MX' || r.name !== name));
		if (usable.some((r) => r.ttl != null && r.ttl !== 'Auto' && (!/^\d+$/.test(String(r.ttl)) || Number(r.ttl) !== 1 && (Number(r.ttl) < 60 || Number(r.ttl) > 86400)))) return;
		const checked = await cfDNS(usable).catch(() => null);
		if (checked?.conflicts.length) {
			step.state = 'conflict';
			step.reason = 'dnsPolicyConflict';
			step.current.push(...checked.conflicts);
			return;
		}
		if (!checked?.missing.length || !scopes.includes('DNS Write')) return;
		const addOnly = checked.missing.filter((r) => r.type === 'CNAME' && r.name !== name && r.name !== `www.${name}`);
		if (!addOnly.length) return;
		if (direction === 'inbound' && dns.mx == null) return;
		operations.push({ action: 'add-dns', direction, provider: step.provider, account: zone.account.id, zone: zone.id,
			resource: step.reference ?? name, records: addOnly, current: [...step.current], proposed: [...step.proposed] });
	};

	if (inbound === 'resend' || outbound === 'resend') {
		const receiving = inbound === 'resend' && relevant('inbound');
		const sending = outbound === 'resend' && relevant('outbound');
		const steps = [receiving ? result.inbound : null, sending ? result.outbound : null].filter((step): step is SetupStep => !!step);
		const readKey = env.RESEND_SETUP_API_KEY || env.RESEND_RECEIVING_API_KEY || env.RESEND_API_KEY;
		if (!readKey) for (const step of steps) step.state = 'permission';
		else if (steps.length) try {
			const client = createResendClient(readKey);
			const list = await client.listDomains();
			const matches = list.filter((row) => row.name?.toLowerCase() === name);
			const match = matches.length === 1 ? matches[0] : null;
			const remote = match && await client.getDomain(match.id);
			if (matches.length > 1 || (remote && (remote.name?.toLowerCase() !== name || remote.id !== match?.id))) throw new Error('Resend domain identity is ambiguous');
			const pinned = [receiving && change?.direction !== 'inbound' ? domain.inbound_ref : null, sending && change?.direction !== 'outbound' ? domain.outbound_ref : null].filter(Boolean);
			const mismatch = pinned.some((id) => id !== remote?.id);
			const account = env.RESEND_SETUP_ACCOUNT_KEY_ID;
			const grant = Boolean(env.RESEND_SETUP_API_KEY && account && !mismatch && (await client.listApiKeys().catch(() => [])).some((key) => key.id === account));
			const records = (remote?.records ?? []).map((record) => ({
				kind: record.record.toLowerCase(), status: record.status, dns: dnsRecord(name, record)
			})).filter((r): r is typeof r & { dns: DnsRecord } => !!r.dns);
			const requiredMx = records.filter((r) => r.dns.type === 'MX' && r.dns.name === name);
			if (remote && !mismatch) {
				if (receiving) result.inbound.url = `https://resend.com/domains/${encodeURIComponent(remote.id)}`;
				if (sending) result.outbound.url = `https://resend.com/domains/${encodeURIComponent(remote.id)}`;
			}
			const hostedMx = dns.mx ?? [];
			const mxConflict = hostedMx.some((existing) => !requiredMx.some((record) => recordKey(record.dns) === recordKey(existing)));
			if (receiving) {
				const step = result.inbound;
				step.records = records.filter((r) => r.kind === 'dkim' || requiredMx.includes(r)).map((r) => r.dns);
				if (requiredMx.length) step.proposed = [...describeMx(requiredMx.map((r) => r.dns)), ...step.proposed];
				if (mxConflict) { step.state = 'conflict'; step.reason = 'mxConflict'; }
				else if (remote && !mismatch) {
					step.reference = remote.id;
					if (remote.capabilities?.receiving === 'enabled' && requiredMx.length) {
					const receivingKey = env.RESEND_RECEIVING_API_KEY || env.RESEND_API_KEY;
					const runtimeDomain = receivingKey && receivingKey !== readKey ? await createResendClient(receivingKey).getDomain(remote.id).catch(() => null) : remote;
					const hook = webhook && env.RESEND_WEBHOOK_SECRET && receivingKey && runtimeDomain?.name?.toLowerCase() === name &&
							(await client.listWebhooks().catch(() => [])).find((hook) => hook.endpoint === webhook && hook.status === 'enabled' && hook.events?.includes('email.received'));
						if (!requiredMx.every((r) => r.status === 'verified') || !mxMatches(hostedMx, requiredMx.map((r) => r.dns))) {
							step.state = 'dns'; step.reason = 'resendDnsIn';
						} else if (!hook) { step.reason = 'resendWebhook'; }
						else { step.state = 'done'; step.reason = 'resendReadyIn'; }
					}
				}
			}
			if (sending && remote && !mismatch) {
				const step = result.outbound;
				const sendingRecords = records.filter((r) => r.kind === 'dkim' || r.kind === 'spf');
				step.records = sendingRecords.map((r) => r.dns);
				step.reference = remote.id;
				if (remote.capabilities?.sending === 'enabled') {
					const dkim = sendingRecords.filter((r) => r.kind === 'dkim');
					const spf = sendingRecords.filter((r) => r.kind === 'spf');
					const legacy = spf.filter((r) => r.dns.type !== 'CNAME');
					const cname = spf.filter((r) => r.dns.type === 'CNAME');
					const spfVerified = legacy.length ? legacy.some((r) => r.dns.type === 'MX') && legacy.some((r) => r.dns.type === 'TXT') &&
						legacy.every((r) => r.status === 'verified') : cname.length > 0 && cname.every((r) => r.status === 'verified');
					const recordsVerified = spfVerified && dkim.length > 0 && dkim.every((r) => r.status === 'verified');
					if (!recordsVerified) { step.state = sendingRecords.length ? 'dns' : 'manual'; step.reason = sendingRecords.length ? 'resendDnsOut' : 'resendManualOut'; }
					else if (env.RESEND_API_KEY) {
						const runtime = env.RESEND_API_KEY === readKey ? remote : await createResendClient(env.RESEND_API_KEY).getDomain(remote.id).catch(() => null);
						if (runtime?.id === remote.id && runtime.name?.toLowerCase() === name) { step.state = 'done'; step.reason = 'resendReadyOut'; }
						else { step.state = 'permission'; step.reason = 'resendSendKey'; }
					}
					else { step.state = 'permission'; step.reason = 'resendSendKey'; }
				}
			}
			if (mismatch) for (const step of steps.filter((step) => step.state !== 'conflict')) { step.state = 'conflict'; step.reason = 'referenceConflict'; }
			if (grant && allowWrites) {
				const enableReceive = receiving && dns.mx != null && !mxConflict && remote?.capabilities?.receiving !== 'enabled';
				const enableSend = sending && remote?.capabilities?.sending !== 'enabled';
				const current = [...result.inbound.current];
				const capabilities = { ...(enableReceive ? { receiving: 'enabled' as const } : {}), ...(enableSend ? { sending: 'enabled' as const } : {}) };
				const proposed = Object.keys(capabilities);
				if (proposed.length) operations.push({
					action: remote ? 'resend-enable' : 'resend-create', provider: 'resend', account, resource: remote?.id ?? name, current,
					capabilities: remote ? capabilities : { receiving: 'disabled', sending: 'disabled', ...capabilities },
					proposed: [...(enableReceive ? result.inbound.proposed : []), ...(enableSend ? [`${name} → Resend`] : [])]
				});
				if (remote && steps.some((step) => step.state === 'dns' && step.records.length) && (!receiving || !requiredMx.length || !mxConflict) &&
					(remote.status !== 'pending' || records.some((r) => r.status === 'failed'))) {
					operations.push({ action: 'resend-verify', provider: 'resend', account, resource: remote.id, current,
						proposed: ['Resend'], records: records.map((r) => r.dns) });
				}
			} else if (!mismatch) {
				for (const step of steps.filter((step) => step.state === 'manual' && step.reason !== 'resendWebhook')) step.state = 'permission';
			}
			if (receiving && result.inbound.state === 'dns') await addDNSOperation(result.inbound, 'inbound');
			if (sending && result.outbound.state === 'dns') await addDNSOperation(result.outbound, 'outbound');
		} catch (error) {
			for (const step of steps) { step.state = denied(error) ? 'permission' : 'unavailable'; }
		}
	}

	if (inbound === 'nightmail' || outbound === 'nightmail') {
		const receiving = inbound === 'nightmail' && relevant('inbound');
		const sending = outbound === 'nightmail' && relevant('outbound');
		const steps = [receiving ? result.inbound : null, sending ? result.outbound : null].filter((step): step is SetupStep => !!step);
		const readKey = env.NIGHTMAIL_SETUP_API_KEY || env.NIGHTMAIL_API_KEY;
		if (!readKey) for (const step of steps) step.state = 'permission';
		else if (steps.length) try {
			const client = createNightmailClient(readKey);
			const matches = (await client.listDomains()).filter((row) => row.name?.toLowerCase() === name);
			const remote = matches.length === 1 ? await client.getDomain(matches[0].id) : null;
			if (matches.length > 1 || (remote && (remote.name?.toLowerCase() !== name || remote.id !== matches[0].id))) throw new Error('Nightmail domain identity is ambiguous');
			const pinned = [receiving && change?.direction !== 'inbound' ? domain.inbound_ref : null, sending && change?.direction !== 'outbound' ? domain.outbound_ref : null].filter(Boolean);
			const mismatch = pinned.some((id) => id !== remote?.id);
			const runtimeKey = env.NIGHTMAIL_API_KEY;
			const setupKey = env.NIGHTMAIL_SETUP_API_KEY;
			const [identity, runtimeIdentity] = await Promise.all([
				client.me().catch(() => null),
				runtimeKey && runtimeKey !== readKey ? createNightmailClient(runtimeKey).me().catch(() => null) : null
			]);
			const account = identity?.workspaceId;
			const runtime = runtimeKey === readKey ? identity : runtimeIdentity;
			const sameWorkspace = Boolean(account && account === runtime?.workspaceId);
			const grant = Boolean(setupKey && account && allowWrites && !mismatch && (!runtimeKey || sameWorkspace));
			const runtimeDomainAllowed = sameWorkspace && Array.isArray(runtime?.domains) &&
				(!runtime.domains.length || runtime.domains.some((scope) => name === scope || name.endsWith(`.${scope}`)));
			const hostedMx = dns.mx ?? [];
			const inboundDomain = receiving && remote && !mismatch ? await client.getInboundDomain(remote.id).catch((error: unknown) => {
				result.inbound.state = denied(error) ? 'permission' : 'unavailable';
				return null;
			}) : null;
			const receivingRecords = (inboundDomain?.dns ?? remote?.dns?.filter((record) => record.purpose === 'receiving') ?? [])
				.map((record) => dnsRecord(name, record)).filter((record): record is DnsRecord => record?.type === 'MX' && record.name === name);
			const mxConflict = hostedMx.some((existing) => !receivingRecords.some((record) => recordKey(record) === recordKey(existing)));
			const enabled = !!inboundDomain && !['off', 'disabling', 'disabled', 'failed'].includes(inboundDomain.status);
			if (receiving) {
				const step = result.inbound;
				step.records = receivingRecords;
				if (receivingRecords.length) step.proposed = [...describeMx(receivingRecords), ...step.proposed];
				if (mxConflict) { step.state = 'conflict'; step.reason = 'mxConflict'; }
				else if (remote && !mismatch) {
					step.reference = remote.id;
					if (enabled && inboundDomain.catchAll === 'create_address' && receivingRecords.length) {
						if (inboundDomain.status !== 'active' || !mxMatches(hostedMx, receivingRecords)) { step.state = 'dns'; step.reason = 'nightmailDnsIn'; }
						else {
							step.reason = 'nightmailWebhook';
							const suffix = nightmailWebhook?.slice(-4);
							if (suffix && env.NIGHTMAIL_WEBHOOK_SECRET && runtimeDomainAllowed && runtime?.permissions?.includes('read')) {
								try {
									const hooks = await client.listInboundWebhooks();
									if (hooks.some((row) => row.name === nightmailWebhook && !row.paused && row.addressIds == null &&
										row.eventTypes?.includes('message.received') && ['nightmail', 'bane', 'inbound'].includes(row.format) && row.url?.endsWith(suffix))) {
										step.state = 'done'; step.reason = 'nightmailReadyIn';
									}
								} catch (error) {
									step.state = denied(error) ? 'permission' : 'unavailable';
									step.reason = 'nightmailWebhookCheckFailed';
								}
							}
						}
					}
				}
			}
			if (sending && remote && !mismatch) {
				const step = result.outbound;
				step.records = (remote.dns ?? []).filter((record) => record.purpose === 'sending' || record.purpose === 'mail_from')
					.map((record) => dnsRecord(name, record)).filter((record): record is DnsRecord => !!record);
				step.reference = remote.id;
				if (remote.sending !== 'verified') { step.state = step.records.length ? 'dns' : 'manual'; step.reason = step.records.length ? 'nightmailDnsOut' : 'nightmailManualOut'; }
				else if (runtimeDomainAllowed && runtime?.permissions?.includes('send')) { step.state = 'done'; step.reason = 'nightmailReadyOut'; }
				else { step.state = 'permission'; step.reason = 'nightmailSendKey'; }
			}
			if (mismatch) for (const step of steps.filter((step) => step.state !== 'conflict')) { step.state = 'conflict'; step.reason = 'referenceConflict'; }
			if (grant) {
				const current = [...result.inbound.current];
				if (!remote) {
					operations.push({ action: 'nightmail-create', provider: 'nightmail', account, resource: name, current, proposed: [`${name} → Nightmail`] });
				} else {
					const host = receivingRecords.length ? null : name;
					if (receiving && result.inbound.state === 'manual' && dns.mx != null && !mxConflict &&
						(!enabled || host && inboundDomain?.catchAll === 'create_address')) {
						operations.push({ action: 'nightmail-receive', direction: 'inbound', provider: 'nightmail', account, resource: remote.id, current,
							receiving: { host, enable: !enabled }, proposed: [...result.inbound.proposed] });
					}
					if (sending && result.outbound.state === 'dns') {
						operations.push({ action: 'nightmail-verify', provider: 'nightmail', account, resource: remote.id, current,
							proposed: ['Nightmail'], records: result.outbound.records });
					}
				}
			} else if (!mismatch) {
				for (const step of steps.filter((step) => step.state === 'manual' && step.reason !== 'nightmailWebhook')) step.state = 'permission';
			}
			if (receiving && result.inbound.state === 'dns') await addDNSOperation(result.inbound, 'inbound');
			if (sending && result.outbound.state === 'dns') await addDNSOperation(result.outbound, 'outbound');
		} catch (error) {
			for (const step of steps) { step.state = denied(error) ? 'permission' : 'unavailable'; }
		}
	}

	if (inbound === 'cloudflare' && relevant('inbound')) {
		const step = result.inbound;
		if (!zone || zone.name !== name) {
			step.state = 'permission';
			if (dns.mx?.some((mx) => !/^route[1-3]\.mx\.cloudflare\.net$/.test(mx.value))) { step.state = 'conflict'; step.reason = 'mxConflict'; }
		} else try {
			const routing = await inspectCloudflareRouting(env, zone);
			const { settings, required, catchall, worker, workerValid, rules } = routing;
			const expected = required.filter((record) => record.type === 'MX' && record.name === name);
			const knownReference = reference(zone, name);
			step.records = required;
			step.reference = knownReference;
			step.url = `https://dash.cloudflare.com/${zone.account.id}/${zone.name}/email/routing`;
			if (expected.length) step.proposed = [...describeMx(expected), ...step.proposed];
			const externalMx = dns.mx?.some((record) => !expected.some((want) => recordKey(record) === recordKey(want)));
			const rightWorker = !!(workerValid && catchall?.enabled && catchall.actions?.length === 1 && catchall.actions[0].type === 'worker' && catchall.actions[0].value?.length === 1 && catchall.actions[0].value[0] === worker);
			const existingTarget = catchall?.enabled && !rightWorker;
			if (existingTarget) step.current.push(...(catchall.actions ?? []).map((action) => `${action.type}: ${action.value?.join(', ') ?? ''}`));
			const activeRules = rules?.filter((rule) => rule.enabled) ?? [];
			if (activeRules.length) step.current.push(...activeRules.flatMap((rule) => rule.actions.map((action) => `${rule.id}: ${action.type} ${action.value?.join(', ') ?? ''}`)));
			if (domain.inbound_ref?.includes('/') && change?.direction !== 'inbound' && domain.inbound_ref !== knownReference) { step.state = 'conflict'; step.reason = 'referenceConflict'; }
			else if (externalMx || existingTarget || activeRules.some((rule) => rule.actions?.length !== 1 || rule.actions[0].type !== 'worker' || rule.actions[0].value?.[0] !== worker)) { step.state = 'conflict'; step.reason = externalMx ? 'mxConflict' : 'cfRuleConflict'; }
			else if (settings.enabled && settings.status === 'ready' && rightWorker && rules && mxMatches(dns.mx ?? [], expected)) { step.state = 'done'; step.reason = 'cfReadyIn'; }
			else {
			const base = { provider: 'cloudflare' as const, direction: 'inbound' as const, account: zone.account.id, zone: zone.id, worker, current: [...step.current], proposed: [...step.proposed] };
				if (allowWrites && workerValid && rules?.every((rule) => !rule.enabled) && catchall?.enabled === false && catchall.source !== 'wrangler') {
					if (!settings.enabled && settings.status === 'unconfigured' && dns.mx?.length === 0 && expected.length &&
						scopes.includes('Zone Settings Write') && scopes.includes('DNS Write')) {
						const checked = await cfDNS(required).catch(() => null);
						if (checked && !checked.conflicts.length && checked.missing.length === required.length && required.every((r) =>
							r.type === 'MX' && r.name === name || r.type === 'TXT' && (r.name === name && /^"?v=spf1\b/i.test(r.value) || r.name.endsWith(`._domainkey.${name}`)))) {
							operations.push({ ...base, action: 'cf-enable', resource: name, records: required });
						}
					}
				}
				if (settings.enabled && rightWorker) { step.state = 'dns'; step.reason = 'cfRoutingDns'; }
				else if (!workerValid) step.state = 'permission';
			}
		} catch (error) { step.state = denied(error) ? 'permission' : 'unavailable'; }
	}

	if (outbound === 'cloudflare' && relevant('outbound')) {
		const step = result.outbound;
		if (!zone) step.state = 'permission';
		else try {
			const sending = await inspectCloudflareSending(env, zone, name);
			if (sending) {
				step.reference = reference(zone, sending.sender.tag);
				step.records = sending.records;
				if (domain.outbound_ref?.includes('/') && change?.direction !== 'outbound' && domain.outbound_ref !== step.reference) { step.state = 'conflict'; step.reason = 'referenceConflict'; }
				else if (sending.sender.enabled) {
					const required = sending.records.filter((r) => !r.name.startsWith('_dmarc.'));
					const checked = await cfDNS(required).catch(() => null);
					if (checked?.conflicts.length) { step.state = 'conflict'; step.reason = 'dnsPolicyConflict'; step.current = checked.conflicts; }
					else if (checked && !checked.missing.length && required.some((r) => r.type === 'MX') && required.some((r) => r.name.includes('._domainkey.'))) {
						if (env.EMAIL) { step.state = 'done'; step.reason = 'cfReadyOut'; }
						else { step.state = 'permission'; step.reason = 'cfBinding'; }
					} else { step.state = checked ? 'dns' : 'permission'; step.reason = 'cfSendingDns'; }
					if (step.state === 'dns') await addDNSOperation(step, 'outbound');
				}
			}
		} catch (error) { step.state = denied(error) ? 'permission' : 'unavailable'; }
	}

	if (relevant('inbound') && dns.mx && dns.mx.length && !result.inbound.records.some((r) => r.type === 'MX') && result.inbound.state !== 'conflict' &&
		(inbound === 'resend' || dns.mx.some((mx) => !/^route[1-3]\.mx\.cloudflare\.net$/.test(mx.value)))) {
		result.inbound.state = 'conflict'; result.inbound.reason = 'mxUnknown';
	}
	const safeOperations = operations.filter((operation) => operation.direction !== 'inbound' || result.inbound.state !== 'conflict');
	return { ...result, operations: safeOperations.sort((a, b) => `${a.action}:${a.direction ?? ''}`.localeCompare(`${b.action}:${b.direction ?? ''}`)) };
}
