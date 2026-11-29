import type { DnsRecord } from '$lib/domain-setup';

export const dnsName = (name: string) => name.replace(/\.$/, '').toLowerCase();

export async function lookupDns(name: string, type: 'MX' | 'NS') {
	const query = new URLSearchParams({ name, type });
	const response = await fetch(`https://cloudflare-dns.com/dns-query?${query}`, {
		headers: { Accept: 'application/dns-json' }, redirect: 'manual', signal: AbortSignal.timeout(5_000)
	});
	if (!response.ok) throw new Error('DNS lookup unavailable');
	const data = await response.json() as { Status?: number; TC?: boolean; Answer?: { name: string; type: number; data: string }[] };
	if ((data.Status !== 0 && data.Status !== 3) || data.TC) throw new Error('DNS lookup inconclusive');
	const answers = data.Answer ?? [];
	return answers.filter((answer) => dnsName(answer.name) === name);
}

export async function inspectDns(name: string) {
	const [mx, authority] = await Promise.all([
		lookupDns(name, 'MX').then((result) => {
			if (result.some((answer) => answer.type === 5)) throw new Error('MX owner is an alias');
			return result.filter((answer) => answer.type === 15).map((answer) => {
				const match = /^(\d+)\s+(\S+)$/.exec(answer.data);
				if (!match) throw new Error('Invalid MX answer');
				return { type: 'MX', name, priority: Number(match[1]), value: match[2] === '.' ? '.' : dnsName(match[2]), ttl: null } as const;
			}).sort((a, b) => recordKey(a).localeCompare(recordKey(b)));
		}).catch(() => null),
		findAuthority(name).catch(() => null)
	]);
	return { mx, authority };
}

async function findAuthority(name: string) {
	const parts = name.split('.');
	for (let i = 0; i < Math.min(parts.length - 1, 8); i++) {
		const candidate = parts.slice(i).join('.');
		const answers = await lookupDns(candidate, 'NS');
		const servers = [...new Set(answers.filter((answer) => answer.type === 2).map((answer) => dnsName(answer.data)))].sort();
		if (!servers.length) continue;
		const known = [
			['.ns.cloudflare.com', 'Cloudflare', 'https://dash.cloudflare.com/'],
			['.awsdns-', 'Amazon Route 53', 'https://console.aws.amazon.com/route53/'],
			['.domaincontrol.com', 'GoDaddy', 'https://dcc.godaddy.com/control/portfolio'],
			['.registrar-servers.com', 'Namecheap', 'https://ap.www.namecheap.com/domains/list/']
		].find(([suffix]) => servers.every((server) => server.includes(suffix) && (suffix === '.awsdns-' ? /\.awsdns-\d+\.(com|net|org|co\.uk)$/.test(server) : server.endsWith(suffix))));
		return { name: candidate, host: known?.[1] ?? '', servers, url: known?.[2] ?? '' };
	}
	return null;
}

export function recordKey(record: DnsRecord) {
	const value = record.type === 'TXT' ? record.value.replace(/^"(.*)"$/, '$1') : dnsName(record.value);
	return JSON.stringify([record.type, record.name, value, record.priority]);
}

export function dnsRecord(domain: string, value: { type?: string; name?: string; value?: string; priority?: number; ttl?: string | number }): DnsRecord | null {
	if ((value.type !== 'MX' && value.type !== 'TXT' && value.type !== 'CNAME') || typeof value.name !== 'string' || typeof value.value !== 'string' || !value.value) return null;
	const rawName = dnsName(value.name);
	const host = rawName === '@' || rawName === '' ? domain : rawName === domain || rawName.endsWith(`.${domain}`) ? rawName : `${rawName}.${domain}`;
	if (!/^[a-z0-9_.-]+$/.test(host) || host.length > 253 || value.name.endsWith('.') && rawName !== domain && !rawName.endsWith(`.${domain}`)) return null;
	if (value.type === 'MX' && (!Number.isInteger(value.priority) || value.priority! < 0 || value.priority! > 65535)) return null;
	return { type: value.type, name: host, value: value.value, priority: value.type === 'MX' ? value.priority! : null, ttl: value.ttl ?? null };
}

export function describeMx(records: DnsRecord[]) {
	return records.map((record) => `${record.name} → ${record.value} (${record.priority})`);
}
