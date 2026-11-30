import { json, type RequestHandler } from '@sveltejs/kit';
import { deleteUser, resetUserPassword, setUserAdmin, setUserPassword } from '$lib/server/auth';

export const PATCH: RequestHandler = async ({ params, request, locals, platform }) => {
	if (!locals.user?.is_admin) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = platform?.env.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	// `password` sets a permanent password (the CLI's `users passwd`);
	// `temporaryPassword` is the Admin reset, which the user must replace at
	// their next sign-in.
	const body = (await request.json()) as {
		password?: unknown;
		temporaryPassword?: unknown;
		isAdmin?: unknown;
	};
	const hasPassword = body.password !== undefined;
	const hasTemporaryPassword = body.temporaryPassword !== undefined;
	const hasRole = body.isAdmin !== undefined;

	if (!hasPassword && !hasTemporaryPassword && !hasRole) {
		return json({ error: 'Nothing to update' }, { status: 400 });
	}

	if (hasPassword && hasTemporaryPassword) {
		return json({ error: 'Send either password or temporaryPassword, not both' }, { status: 400 });
	}

	if (
		hasTemporaryPassword &&
		(typeof body.temporaryPassword !== 'string' || !body.temporaryPassword)
	) {
		return json({ error: 'Temporary password is required' }, { status: 400 });
	}

	if (hasRole && typeof body.isAdmin !== 'boolean') {
		return json({ error: 'isAdmin must be a boolean' }, { status: 400 });
	}

	if (hasPassword && (typeof body.password !== 'string' || !body.password)) {
		return json({ error: 'Password is required' }, { status: 400 });
	}

	try {
		if (hasRole) {
			await setUserAdmin(db, locals.user, params.id!, body.isAdmin as boolean);
		}

		if (hasPassword) {
			await setUserPassword(db, params.id!, body.password as string);
		}

		if (hasTemporaryPassword) {
			await resetUserPassword(db, locals.user, params.id!, body.temporaryPassword as string);
		}

		return json({ ok: true });
	} catch (error) {
		return json(
			{ error: error instanceof Error ? error.message : 'Failed to update user' },
			{ status: 400 }
		);
	}
};

export const DELETE: RequestHandler = async ({ params, locals, platform }) => {
	if (!locals.user?.is_admin) {
		return json({ error: 'Forbidden' }, { status: 403 });
	}

	const db = platform?.env.DB;
	if (!db) return json({ error: 'Database unavailable' }, { status: 503 });

	try {
		await deleteUser(db, platform?.env.ATTACHMENTS, locals.user, params.id!);
		return json({ ok: true });
	} catch (error) {
		return json(
			{ error: error instanceof Error ? error.message : 'Failed to delete user' },
			{ status: 400 }
		);
	}
};
