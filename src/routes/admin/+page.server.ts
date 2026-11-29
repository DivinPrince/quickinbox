import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { listAllMobileDeviceSessions, listUsers } from '$lib/server/auth';
import { safeEmailProviderKind } from '$lib/server/context';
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

	return {
		users, addresses, unrouted, devices, domains: locals.domains, managedDomains, providerKind, loadError: null,
		worker: platform.env.CLOUDFLARE_SETUP_WORKER ?? null,
		legacy: parseMailDomains(platform.env.CLOUDFLARE_MAIL_DOMAINS).some((name) => !managedDomains.some((domain) => domain.name === name)) ||
			managedDomains.some((domain) => !domain.inbound_provider && !domain.disconnected_at)
	};
};
