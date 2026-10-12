import { json, type RequestHandler } from '@sveltejs/kit';
import {
	codeForSendError,
	describeProviderError,
	outboundProviderFor,
	statusForProviderError
} from '$lib/server/context';
import {
	deleteEmailsPermanently,
	expandToThreads,
	getEmailForUser,
	listThreadMessages,
	markThreadRead,
	setEmailFlags
} from '$lib/server/mail-store';
import {
	assertReplyReviewed,
	replyTarget,
	resolveReplyFromAddress,
	sendAndStore
} from '$lib/server/outbox';
import { keyAlreadySent, readIdempotencyKey } from '$lib/server/send-attempts';
import { apiSendPolicyFor } from '$lib/server/send-policy';
import { parseEmailAddresses } from '$lib/server/email-address';
import { buildReferences, displaySubject } from '$lib/server/threads';
import { isInboxCategory } from '$lib/mail/categories';
import { rememberSenders } from '$lib/server/labels';
import { authorizeMailPatch } from '$lib/server/api-access';
import type { OutboundAttachmentInput } from '$lib/types';

type ReplyBody = {
	fromAddressId?: string;
	to?: string;
	cc?: string;
	bcc?: string;
	text?: string;
	html?: string;
	attachments?: OutboundAttachmentInput[];
	/** The recipients a reviewing agent expects; the send fails if the thread moved on. */
	expectedRecipients?: string[];
};

export const GET: RequestHandler = async ({ params, locals, platform }) => {
	const db = platform?.env.DB;
	if (!db || !locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const email = await getEmailForUser(db, locals.user.id, params.id!);
	if (!email) {
		return json({ error: 'Not found' }, { status: 404 });
	}

	await markThreadRead(db, locals.user.id, email);
	const messages = await listThreadMessages(db, locals.user.id, email);

	return json({
		threadId: email.thread_id ?? email.id,
		subject: displaySubject(messages[0]?.subject ?? email.subject),
		messages: messages.map((message) => ({ ...message, reply_target: replyTarget(message) }))
	});
};

/** Flag toggles from the list and the reader — applied to the whole thread. */
export const PATCH: RequestHandler = async ({ params, request, locals, platform }) => {
	const db = platform?.env.DB;
	if (!db || !locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const body = (await request.json()) as {
		isRead?: boolean;
		isStarred?: boolean;
		archived?: boolean;
		trashed?: boolean;
		spam?: boolean;
		category?: string;
		/** Set to limit the change to this one message instead of the thread. */
		messageOnly?: boolean;
	};

	if (locals.authMethod === 'api_token') {
		const access = authorizeMailPatch({
			authMethod: 'api_token',
			scopes: locals.apiScopes,
			trashed: body.trashed
		});
		if (!access.ok) {
			return json({ error: access.error }, { status: access.status });
		}
	}

	const threadWide = body.archived !== undefined || body.spam !== undefined || body.category !== undefined;
	const ids =
		body.messageOnly && !threadWide
			? [params.id!]
			: await expandToThreads(db, locals.user.id, [params.id!]);

	if (body.category !== undefined && !isInboxCategory(body.category)) {
		return json({ error: 'Unknown category' }, { status: 400 });
	}

	const changed = await setEmailFlags(db, locals.user.id, ids, {
		isRead: body.isRead,
		isStarred: body.isStarred,
		archived: body.archived,
		trashed: body.trashed,
		spam: body.spam,
		spamSource: body.spam === undefined ? undefined : 'user',
		category: isInboxCategory(body.category) ? body.category : undefined,
		categorySource: body.category !== undefined ? 'user' : undefined
	});

	if (changed === 0) {
		return json({ error: 'Not found' }, { status: 404 });
	}

	if (body.spam === true) await rememberSenders(db, locals.user.id, ids, 'spam');
	if (body.spam === false) await rememberSenders(db, locals.user.id, ids, 'safe');

	return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ params, locals, platform }) => {
	const db = platform?.env.DB;
	if (!db || !locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const ids = await expandToThreads(db, locals.user.id, [params.id!]);
	const removed = await deleteEmailsPermanently(db, platform?.env.ATTACHMENTS, locals.user.id, ids);

	if (removed === 0) {
		return json({ error: 'Not found' }, { status: 404 });
	}

	return json({ ok: true });
};

export const POST: RequestHandler = async ({ params, request, locals, platform }) => {
	const db = platform?.env.DB;
	const bucket = platform?.env.ATTACHMENTS;
	if (!db || !bucket || !locals.user) {
		return json({ error: 'Unauthorized' }, { status: 401 });
	}

	const original = await getEmailForUser(db, locals.user.id, params.id!);
	if (!original) {
		return json({ error: 'Not found' }, { status: 404 });
	}

	const idempotencyKey = readIdempotencyKey(request);
	if (idempotencyKey === null) {
		return json({ error: 'Invalid Idempotency-Key' }, { status: 400 });
	}

	const body = (await request.json()) as ReplyBody;
	if (!body.text?.trim() && !body.html?.trim()) {
		return json({ error: 'Message body is required' }, { status: 400 });
	}

	const subject = /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`;
	// Replying to our own message continues the conversation with its recipient.
	const to =
		body.to?.trim() ||
		(original.direction === 'inbound' ? original.from_addr : original.to_addr);
	const cc = body.cc?.trim() || undefined;
	const bcc = body.bcc?.trim() || undefined;

	// Reply from the mailbox that received the original. Catch-all mail uses
	// that exact recipient when the user can send on the domain.
	const fromAddress = body.fromAddressId
		? undefined
		: await resolveReplyFromAddress(db, locals.user, original);

	try {
		// A retry of a reply that already went out only replays it.
		const replaying = idempotencyKey
			? await keyAlreadySent(db, locals.user.id, idempotencyKey)
			: false;
		if (Array.isArray(body.expectedRecipients) && !replaying) {
			await assertReplyReviewed(
				db,
				locals.user.id,
				original,
				// Every recipient counts: a Cc is as much an audience as the To.
				parseEmailAddresses([to, cc, bcc].filter(Boolean).join(',')),
				body.expectedRecipients.filter((value) => typeof value === 'string')
			);
		}

		const provider = outboundProviderFor(platform);
		const { emailId } = await sendAndStore(
			{ DB: db, ATTACHMENTS: bucket },
			provider,
			locals.user,
			{
				fromAddressId: body.fromAddressId,
				fromAddress,
				to,
				cc,
				bcc,
				subject,
				text: body.text,
				html: body.html,
				inReplyTo: original.message_id,
				// Carry the chain forward so the recipient's client — and ours,
				// when they answer — keeps the conversation together.
				references: buildReferences(original.references_header, original.message_id),
				replyToEmailId: original.id,
				attachments: body.attachments,
				idempotencyKey,
				apiPolicy: apiSendPolicyFor(locals.authMethod, platform?.env)
			}
		);

		return json({ ok: true, id: emailId });
	} catch (error) {
		return json(
			{
				error: describeProviderError(error, 'Failed to send reply'),
				code: codeForSendError(error)
			},
			{ status: statusForProviderError(error) }
		);
	}
};
