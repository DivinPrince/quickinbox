import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => ({
	domains: locals.domains,
	isAdmin: locals.user?.is_admin ?? false
});
