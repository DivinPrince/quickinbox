import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { listAllMobileDeviceSessions, listUsers } from '$lib/server/auth';
import { legacyOutboundFor, safeEmailProviderKind } from '$lib/server/context';
import { listAllAddresses, listDomains, listUnroutedEmails } from '$lib/server/domains';
import { parseMailDomains } from '$lib/server/email-provider';

export const load: PageServerLoad = async ({ locals, platform }) => {
	if (!locals.user?.is_admin) {
		throw error(403, 'Forbidden');
	}

	const providerKind = safeEmailProviderKind(platform);
	const db = platform?.env.DB;
	if (!db) {
		return {
			users: [],
			addresses: [],
			domains: locals.domains,
			managedDomains: [],
			legacyOutbound: {},
			worker: null,
			legacy: false,
			unrouted: [],
			devices: [],
			providerKind,
			loadError: 'Database unavailable'
		};
	}

	const [users, addresses, unrouted, devices, managedDomains] = await Promise.all([
		listUsers(db),
		listAllAddresses(db),
		listUnroutedEmails(db, 25),
		listAllMobileDeviceSessions(db),
		listDomains(db, true)
	]);

	const legacyOutbound = Object.fromEntries(managedDomains.filter((domain) => !domain.outbound_provider).flatMap((domain) => {
		try { return [[domain.id, legacyOutboundFor(platform, domain)]]; } catch { return []; }
	}));

	return {
		users, addresses, unrouted, devices, domains: locals.domains, managedDomains, legacyOutbound, providerKind, loadError: null,
		worker: platform.env.CLOUDFLARE_SETUP_WORKER ?? null,
		legacy: parseMailDomains(platform.env.CLOUDFLARE_MAIL_DOMAINS).some((name) => !managedDomains.some((domain) => domain.name === name)) ||
			managedDomains.some((domain) => !domain.inbound_provider && !domain.disconnected_at)
	};
};
