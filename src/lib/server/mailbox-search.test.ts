import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { listMailbox } from './mail-store';
import { createTestDb, insertTestUser } from './test-db';

const USER = 'user-1';

type Seed = {
	id: string;
	subject?: string;
	from?: string;
	fromName?: string | null;
	to?: string;
	body?: string | null;
	html?: string | null;
	direction?: 'inbound' | 'outbound';
	archived?: boolean;
	deleted?: boolean;
	read?: boolean;
	at: string;
	thread?: string;
};

function setup(seeds: Seed[], attachments: { emailId: string; filename: string }[] = []) {
	const { db, sqlite } = createTestDb();
	insertTestUser(sqlite, USER);
	for (const seed of seeds) {
		sqlite
			.query(
				`INSERT INTO emails (id, user_id, direction, from_addr, from_name, to_addr, subject, body_text, body_html,
				                     thread_id, is_read, archived_at, deleted_at, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
			)
			.run(
				seed.id,
				USER,
				seed.direction ?? 'inbound',
				seed.from ?? 'someone@other.test',
				seed.fromName ?? null,
				seed.to ?? 'me@example.com',
				seed.subject ?? 'Hello',
				seed.body === undefined ? 'Body' : seed.body,
				seed.html ?? null,
				seed.thread ?? seed.id,
				seed.read ? 1 : 0,
				seed.archived ? seed.at : null,
				seed.deleted ? seed.at : null,
				seed.at
			);
	}
	for (const [index, attachment] of attachments.entries()) {
		sqlite
			.query(
				`INSERT INTO email_attachments (id, email_id, filename, content_type, size_bytes, content_base64)
				 VALUES (?, ?, ?, 'application/pdf', 10, '')`
			)
			.run(`att-${index}`, attachment.emailId, attachment.filename);
	}
	return db;
}

const ids = (page: { threads: { thread_id: string }[] }) => page.threads.map((thread) => thread.thread_id).sort();

describe('mailbox search', () => {
	test('matches every word in any order and any field', async () => {
		const db = setup([
			{ id: 'a', subject: 'Your invoice', body: 'From the Nila team', at: '2026-12-01 10:00:00' },
			{ id: 'b', subject: 'Nila invoice', at: '2026-12-02 10:00:00' },
			{ id: 'c', subject: 'Invoice only', at: '2026-12-03 10:00:00' }
		]);
		const page = await listMailbox(db, USER, { view: 'inbox', q: 'nila invoice' });
		assert.deepEqual(ids(page), ['a', 'b']);
	});

	test('searching the inbox also finds archived and sent mail, but not trash', async () => {
		const db = setup([
			{ id: 'inbox', subject: 'Quarterly report', at: '2026-12-01 10:00:00' },
			{ id: 'archived', subject: 'Quarterly report v2', archived: true, at: '2026-12-02 10:00:00' },
			{ id: 'sent', subject: 'Re: quarterly report', direction: 'outbound', at: '2026-12-03 10:00:00' },
			{ id: 'trashed', subject: 'Quarterly report old', deleted: true, at: '2026-12-04 10:00:00' }
		]);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'quarterly' })), [
			'archived',
			'inbox',
			'sent'
		]);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'quarterly in:inbox' })), ['inbox']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'quarterly in:trash' })), ['trashed']);
	});

	test('finds sender names, attachment names and HTML-only bodies', async () => {
		const db = setup(
			[
				{ id: 'named', fromName: 'Fabrice Byiringiro', at: '2026-12-01 10:00:00' },
				{ id: 'file', at: '2026-12-02 10:00:00' },
				{ id: 'html', body: null, html: '<p>Withdrawal initiated</p>', at: '2026-12-03 10:00:00' }
			],
			[{ emailId: 'file', filename: 'RURA_Sample_Letter.docx' }]
		);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'fabrice' })), ['named']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'rura' })), ['file']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'withdrawal' })), ['html']);
	});

	test('applies operators and exclusions', async () => {
		const db = setup(
			[
				{ id: 'sam', from: 'sam@bank.test', subject: 'Statement', read: true, at: '2026-11-01 10:00:00' },
				{ id: 'news', from: 'news@bank.test', subject: 'Newsletter', at: '2026-12-05 10:00:00' },
				{ id: 'pdf', from: 'sam@bank.test', subject: 'Receipt', at: '2026-12-06 10:00:00' }
			],
			[{ emailId: 'pdf', filename: 'receipt.pdf' }]
		);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'from:sam' })), ['pdf', 'sam']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'bank -newsletter' })), ['pdf', 'sam']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'has:attachment' })), ['pdf']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'is:unread from:bank' })), ['news', 'pdf']);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: 'after:2026-12-01 before:2026-12-06' })), [
			'news'
		]);
	});

	test('treats LIKE wildcards literally', async () => {
		const db = setup([
			{ id: 'pct', subject: '50% off', at: '2026-12-01 10:00:00' },
			{ id: 'plain', subject: '50 people', at: '2026-12-02 10:00:00' }
		]);
		assert.deepEqual(ids(await listMailbox(db, USER, { view: 'inbox', q: '50%' })), ['pct']);
	});

	test('returns a snippet around the match', async () => {
		const db = setup([
			{
				id: 'deep',
				subject: 'Update',
				body: `${'intro text '.repeat(40)}your withdrawal has been initiated`,
				at: '2026-12-01 10:00:00'
			}
		]);
		const page = await listMailbox(db, USER, { view: 'inbox', q: 'withdrawal' });
		assert.ok(page.threads[0].snippet?.includes('withdrawal has been initiated'));
	});
});

describe('mailbox cursor paging', () => {
	function many(count: number) {
		return Array.from({ length: count }, (_, index) => ({
			id: `m${String(index).padStart(3, '0')}`,
			// Pairs share a timestamp to exercise the tie-break.
			at: `2026-12-01 10:${String(Math.floor(index / 2)).padStart(2, '0')}:00`
		}));
	}

	test('walks every conversation exactly once, newest first', async () => {
		const db = setup(many(23));
		const seen: string[] = [];
		let cursor: string | null | undefined = null;
		let pages = 0;
		do {
			const page = await listMailbox(db, USER, { view: 'inbox', category: null, pageSize: 5, cursor });
			seen.push(...page.threads.map((thread) => thread.thread_id));
			cursor = page.nextCursor;
			pages++;
		} while (cursor && pages < 10);
		assert.equal(pages, 5);
		assert.equal(new Set(seen).size, 23);
		assert.equal(seen[0], 'm022');
	});

	test('new mail does not shift the next page', async () => {
		const db = setup(many(6));
		const first = await listMailbox(db, USER, { view: 'inbox', category: null, pageSize: 3 });
		// Simulate fresh mail arriving between page loads.
		await db
			.prepare(
				`INSERT INTO emails (id, user_id, direction, from_addr, to_addr, subject, body_text, thread_id, created_at)
				 VALUES ('fresh', ?, 'inbound', 'x@other.test', 'me@example.com', 'New', 'New', 'fresh', '2026-12-09 10:00:00')`
			)
			.bind(USER)
			.run();
		const second = await listMailbox(db, USER, {
			view: 'inbox',
			category: null,
			pageSize: 3,
			cursor: first.nextCursor
		});
		assert.deepEqual(
			[...first.threads, ...second.threads].map((thread) => thread.thread_id),
			['m005', 'm004', 'm003', 'm002', 'm001', 'm000']
		);
		assert.equal(second.nextCursor, null);
	});

	test('ignores a malformed cursor', async () => {
		const db = setup(many(2));
		const page = await listMailbox(db, USER, { view: 'inbox', category: null, cursor: 'not-a-cursor' });
		assert.equal(page.threads.length, 2);
	});
});
