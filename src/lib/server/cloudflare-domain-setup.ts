import type { DnsRecord } from '$lib/domain-setup';
import { dnsName, dnsRecord, recordKey, type inspectDns } from './domain-dns';

type Zone = { id: string; name: string; status: string; account: { id: string }; name_servers: string[] };
type CfRecord = { type: string; name: string; content: string; priority?: number; ttl?: number };
type Rule = { id: string; enabled: boolean; actions: { type: string; value?: string[] }[]; source?: string };
type Token = { id: string; status: string; policies?: { effect: string; resources: Record<string, unknown>; permission_groups: { name?: string; id: string }[] }[] };

export class CloudflareSetupError extends Error {
	constructor(readonly status: number) { super('Cloudflare setup request failed'); }
}

export async function cloudflareRequest<T>(token: string, path: string, method = 'GET', body?: unknown): Promise<T> {
	const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
		method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		redirect: 'manual', signal: AbortSignal.timeout(10_000)
	});
	if (!response.ok) throw new CloudflareSetupError(response.status);
	const data = await response.json() as { success: boolean; result: T; result_info?: { total_pages?: number; total_count?: number } };
	if (!data.success || data.result == null || (data.result_info?.total_pages ?? 0) > 1 ||
		Array.isArray(data.result) && (data.result_info?.total_count ?? 0) > data.result.length) throw new CloudflareSetupError(502);
	return data.result;
}

export async function findCloudflareZone(env: App.Platform['env'], authority: Awaited<ReturnType<typeof inspectDns>>['authority']) {
	const token = env.CLOUDFLARE_SETUP_API_TOKEN;
	const account = env.CLOUDFLARE_SETUP_ACCOUNT_ID;
	if (!token || !account || !/^[a-f0-9]{32}$/.test(account) || !authority) return null;
	const zones = await cloudflareRequest<Zone[]>(token, `/zones?${new URLSearchParams({ name: authority.name, 'account.id': account, status: 'active' })}`);
	const matches = zones.filter((zone) => /^[a-f0-9]{32}$/.test(zone.id) && zone.name === authority.name && zone.status === 'active' && zone.account?.id === account &&
		JSON.stringify(zone.name_servers?.map(dnsName).sort()) === JSON.stringify(authority.servers));
	return matches.length === 1 ? matches[0] : null;
}

export async function permissionsForZone(env: App.Platform['env'], zone: Zone): Promise<string[]> {
	const token = env.CLOUDFLARE_SETUP_API_TOKEN;
	const reader = env.CLOUDFLARE_SETUP_POLICY_TOKEN;
	if (!token || !reader) return [];
	try {
		const path = `/accounts/${zone.account.id}/tokens`;
		const verified = await cloudflareRequest<Token>(token, `${path}/verify`);
		if (verified.status !== 'active' || !/^[a-f0-9]{32}$/.test(verified.id)) return [];
		const details = await cloudflareRequest<Token>(reader, `${path}/${verified.id}`);
		if (details.id !== verified.id || details.status !== 'active' || !details.policies?.length || details.policies.some((policy) => policy.effect !== 'allow')) return [];
		const resource = `com.cloudflare.api.account.zone.${zone.id}`;
		return details.policies.flatMap((policy) => {
			if (Object.keys(policy.resources ?? {}).length !== 1 || policy.resources[resource] !== '*') return [];
			return policy.permission_groups.flatMap((group) => group.name ? [group.name] : []);
		});
	} catch {
		return [];
	}
}

export async function inspectCloudflareRouting(env: App.Platform['env'], zone: Zone) {
	const token = env.CLOUDFLARE_SETUP_API_TOKEN!;
	const base = `/zones/${zone.id}/email/routing`;
	const worker = env.CLOUDFLARE_SETUP_WORKER;
	const version = env.CF_VERSION_METADATA?.id;
	const [settings, records, catchall, scripts, rules, deployment] = await Promise.all([
		cloudflareRequest<{ enabled: boolean; status?: string; name: string }>(token, base),
		cloudflareRequest<CfRecord[]>(token, `${base}/dns`),
		cloudflareRequest<Rule>(token, `${base}/rules/catch_all`).catch(() => null),
		worker ? cloudflareRequest<{ id: string; handlers?: string[] }[]>(token, `/accounts/${zone.account.id}/workers/scripts`).catch(() => []) : [],
		cloudflareRequest<Rule[]>(token, `${base}/rules?per_page=100`).catch(() => null),
		worker && version ? cloudflareRequest<{ id: string }>(token, `/accounts/${zone.account.id}/workers/scripts/${encodeURIComponent(worker)}/versions/${encodeURIComponent(version)}`).catch(() => null) : null
	]);
	if (settings.name !== zone.name || typeof settings.enabled !== 'boolean') throw new CloudflareSetupError(502);
	const required = records.map((record) => dnsRecord(zone.name, { ...record, value: record.content }));
	if (required.some((record) => !record)) throw new CloudflareSetupError(502);
	const workerValid = !!(deployment && deployment.id === version && scripts.some((script) => script.id === worker && script.handlers?.includes('email')));
	return { settings, required: required as DnsRecord[], catchall, worker, workerValid, rules };
}

export async function inspectCloudflareSending(env: App.Platform['env'], zone: Zone, name: string) {
	const list = await cloudflareRequest<{ enabled: boolean; name: string; tag: string }[]>(env.CLOUDFLARE_SETUP_API_TOKEN!, `/zones/${zone.id}/email/sending/subdomains`);
	const sender = list.find((row) => row.name === name && /^[a-f0-9]{32}$/.test(row.tag));
	if (!sender) return null;
	const records = await cloudflareRequest<CfRecord[]>(env.CLOUDFLARE_SETUP_API_TOKEN!, `/zones/${zone.id}/email/sending/subdomains/${sender.tag}/dns`);
	return { sender, records: records.map((record) => dnsRecord(zone.name, { ...record, value: record.content })).filter((r): r is DnsRecord => !!r) };
}

export async function missingCloudflareRecords(env: App.Platform['env'], zone: Zone, required: DnsRecord[]) {
	const token = env.CLOUDFLARE_SETUP_API_TOKEN!;
	const missing: DnsRecord[] = [];
	const conflicts: string[] = [];
	await Promise.all([...new Set(required.map((record) => record.name))].map(async (name) => {
		const existing = await cloudflareRequest<CfRecord[]>(token, `/zones/${zone.id}/dns_records?${new URLSearchParams({ 'name.exact': name, per_page: '100' })}`);
		if (!existing.every((record) => dnsName(record.name) === name)) throw new CloudflareSetupError(502);
		const wanted = required.filter((record) => record.name === name);
		const keys = new Set(wanted.map(recordKey));
		for (const record of wanted) {
		const found = existing.map((item) => ({ raw: item, record: dnsRecord(zone.name, { ...item, value: item.content }) }));
			const present = found.some((item) => item.record && recordKey(item.record) === recordKey(record));
			const spf = record.type === 'TXT' && /^"?v=spf1\b/i.test(record.value);
			const dmarc = record.type === 'TXT' && record.name.startsWith('_dmarc.');
			const dkim = record.type === 'TXT' && record.name.includes('._domainkey.');
			const conflicting = found.some(({ raw, record: normalized }) =>
				(raw.type === 'CNAME' || record.type === 'CNAME') && (!normalized || recordKey(normalized) !== recordKey(record)) ||
				(raw.type === record.type && (!normalized || !keys.has(recordKey(normalized))) &&
					(record.type === 'MX' || dmarc || dkim || spf && /^"?v=spf1\b/i.test(raw.content))));
			if (conflicting || dmarc && !present) conflicts.push(name);
			else if (!present) missing.push(record);
		}
	}));
	return { missing: missing.sort((a, b) => recordKey(a).localeCompare(recordKey(b))), conflicts: [...new Set(conflicts)].sort() };
}
