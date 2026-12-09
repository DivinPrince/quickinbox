import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { MailboxFilters, ThreadSummary } from '$lib/types';
import { applyLocalAction, feedKey, mergeRefresh, nextPageUrl } from './mailbox-feed';

function thread(id: string, createdAt: string, extra: Partial<ThreadSummary> = {}): ThreadSummary {
	return {
		thread_id: id,
		latest_id: `${id}-latest`,
		subject: id,
		preview: '',
		participants: [],
		message_count: 1,
		is_read: false,
		is_starred: false,
		is_draft: false,
		is_archived: false,
		is_spam: false,
		has_attachments: false,
		domain_id: null,
		address_id: null,
		status: null,
		category: 'primary',
		labels: [],
		created_at: createdAt,
		...extra
	};
}

const filters: MailboxFilters = {
	q: '',
	unreadOnly: false,
	starredOnly: false,
	attachmentsOnly: false,
	addressId: '',
	category: 'primary',
	labelId: ''
};

describe('feedKey', () => {
	test('changes with what is listed', () => {
		assert.equal(feedKey('inbox', filters), feedKey('inbox', { ...filters }));
		assert.notEqual(feedKey('inbox', filters), feedKey('inbox', { ...filters, q: 'nila' }));
		assert.notEqual(feedKey('inbox', filters), feedKey('archive', filters));
		assert.notEqual(feedKey('inbox', filters), feedKey('inbox', { ...filters, unreadOnly: true }));
	});
});

describe('nextPageUrl', () => {
	test('carries the filters and only an explicit category', () => {
		const url = nextPageUrl('inbox', new URL('https://x.test/inbox'), { ...filters, q: 'from:sam', unreadOnly: true }, 'abc');
		const params = new URL(url, 'https://x.test').searchParams;
		assert.equal(params.get('view'), 'inbox');
		assert.equal(params.get('cursor'), 'abc');
		assert.equal(params.get('q'), 'from:sam');
		assert.equal(params.get('unread'), '1');
		assert.equal(params.get('category'), null);
		const tab = nextPageUrl('inbox', new URL('https://x.test/inbox?category=updates'), filters, 'abc');
		assert.equal(new URL(tab, 'https://x.test').searchParams.get('category'), 'updates');
	});
});

describe('mergeRefresh', () => {
	const loaded = [
		thread('a', '2026-12-09 10:00:00'),
		thread('b', '2026-12-08 10:00:00'),
		thread('c', '2026-12-07 10:00:00'),
		thread('d', '2026-12-06 10:00:00')
	];

	test('keeps older loaded rows under a refreshed first page', () => {
		const first = [thread('new', '2026-12-09 12:00:00'), thread('a', '2026-12-09 10:00:00')];
		assert.deepEqual(
			mergeRefresh(loaded, first, true).map((row) => row.thread_id),
			['new', 'a', 'b', 'c', 'd']
		);
	});

	test('a thread that got a reply moves up instead of repeating', () => {
		const first = [thread('c', '2026-12-09 13:00:00'), thread('a', '2026-12-09 10:00:00')];
		assert.deepEqual(
			mergeRefresh(loaded, first, true).map((row) => row.thread_id),
			['c', 'a', 'b', 'd']
		);
	});

	test('a complete first page replaces everything', () => {
		const first = [thread('a', '2026-12-09 10:00:00')];
		assert.deepEqual(mergeRefresh(loaded, first, false).map((row) => row.thread_id), ['a']);
	});
});

describe('applyLocalAction', () => {
	const rows = [thread('a', '2026-12-09 10:00:00'), thread('b', '2026-12-08 10:00:00')];

	test('removes rows that leave the view', () => {
		assert.deepEqual(applyLocalAction(rows, 'archive', ['a-latest'], 'inbox', filters).map((r) => r.thread_id), ['b']);
		assert.deepEqual(applyLocalAction(rows, 'trash', ['b-latest'], 'archive', filters).map((r) => r.thread_id), ['a']);
		assert.equal(applyLocalAction(rows, 'archive', ['a-latest'], 'starred', filters).length, 2);
	});

	test('patches flags in place', () => {
		const starred = applyLocalAction(rows, 'star', ['a-latest'], 'inbox', filters);
		assert.equal(starred[0].is_starred, true);
		assert.equal(starred[1].is_starred, false);
		assert.equal(applyLocalAction(rows, 'read', ['a-latest'], 'inbox', { ...filters, unreadOnly: true }).length, 1);
	});
});
