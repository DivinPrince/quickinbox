import { json, type RequestHandler } from '@sveltejs/kit';
import {
	bootstrapAdmin,
	countUsers,
	login,
	sessionCookieOptions,
	SESSION_COOKIE
} from '$lib/server/auth';
import { SESSION_DAYS } from '$lib/server/constants';
import {
	ConfigError,
	getEmailProvider,
	getEmailProviderKind,
	safeEmailProviderKind,
	hasProviderConfigured,
	ProviderError
} from '$lib/server/context';
import { connectLegacyDomain, createAddress, setCatchallUser } from '$lib/server/domains';
import { z } from 'zod';

const bootstrap = z.object({
	domainId: z.string().min(1).max(253).optional(),
	localPart: z.string().regex(/^[a-z0-9._%+-]{1,64}$/i).optional(),
	email: z.string().trim().email().max(253).optional(),
	name: z.string().trim().min(1).max(160),
	password: z.string().min(8).max(1024)
}).strict();

export const GET: RequestHandler = async ({ platform }) => {
	const db = platform?.env.DB;
	if (!db) {
		return json({ ready: false, needsSetup: true, providerConfigured: false, providerKind: 'nightmail' });
	}

	const users = await countUsers(db);
	return json({
		ready: true,
		needsSetup: users === 0,
		providerConfigured: hasProviderConfigured(platform),
		providerKind: safeEmailProviderKind(platform)
	});
};

/**
 * First-run bootstrap, done in one shot: connect the chosen provider domain,
 * create the admin, claim their address, make them the catch-all, sign them in.
 */
export const POST: RequestHandler = async ({ request, cookies, platform, url }) => {
	const db = platform?.env.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });
	if (request.headers.get('origin') !== url.origin) return json({ error: 'Forbidden' }, { status: 403 });

	// The whole endpoint is only open while the app is uninitialised.
	if ((await countUsers(db)) > 0) {
		return json({ error: 'Setup already completed' }, { status: 400 });
	}

	const parsed = bootstrap.safeParse(await request.json().catch(() => null));
	if (!parsed.success || !(parsed.data.email || parsed.data.domainId && parsed.data.localPart)) return json({ error: 'Enter valid account details' }, { status: 400 });
	const body = parsed.data;

	try {
		const remote = body.domainId && !body.email ? await getEmailProvider(platform).getDomain(body.domainId) : null;
		const localPart = body.localPart?.toLowerCase() ?? '';
		const address = body.email ?? `${localPart}@${remote!.name}`;

		// The mail address doubles as the login — one identity, not two.
		const user = await bootstrapAdmin(db, {
			email: address,
			name: body.name,
			password: body.password
		});

		if (remote) {
			const domain = await connectLegacyDomain(db, remote, getEmailProviderKind(platform));
			await createAddress(db, { userId: user.id, domainId: domain.id, localPart });
			await setCatchallUser(db, domain.id, user.id);
		}

		const session = await login(db, address, body.password);
		if (session) {
			cookies.set(
				SESSION_COOKIE,
				session.token,
				sessionCookieOptions(SESSION_DAYS * 24 * 60 * 60, url)
			);
		}

		return json({ ok: true, email: address, signedIn: Boolean(session) });
	} catch (error) {
		const message =
			error instanceof ConfigError || error instanceof ProviderError
				? error.message
				: error instanceof Error
					? error.message
					: 'Setup failed';

		return json({ error: message }, { status: 400 });
	}
};
