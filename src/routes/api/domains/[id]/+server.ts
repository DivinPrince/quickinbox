import { json, type RequestHandler } from '@sveltejs/kit';

const moved: RequestHandler = async () => json({ error: 'Domain changes now require an admin browser session. Open Admin → Domains.' }, { status: 410 });

export const PATCH = moved;
export const DELETE = moved;
