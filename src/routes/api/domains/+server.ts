import { json, type RequestHandler } from '@sveltejs/kit';
import { listDomains } from '$lib/server/domains';
import { safeEmailProviderKind } from '$lib/server/context';

export const GET: RequestHandler = async ({ locals, platform }) => {
	const db = platform?.env.DB;
	if (!db || !locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
	return json({ connected: await listDomains(db), available: [], providerConfigured: true, providerKind: safeEmailProviderKind(platform) });
};
