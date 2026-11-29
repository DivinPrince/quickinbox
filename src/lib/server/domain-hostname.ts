export function normalizeHostname(value: string): string | null {
	const input = value.trim().toLowerCase().replace(/\.$/, '');
	if (!input || /[\s/@:#?%\\\[\]]/.test(input)) return null;
	try {
		const host = new URL(`https://${input}`).hostname;
		if (host.length > 253 || !host.includes('.') || /^\d+(?:\.\d+)+$/.test(host)) return null;
		return host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? host : null;
	} catch {
		return null;
	}
}
