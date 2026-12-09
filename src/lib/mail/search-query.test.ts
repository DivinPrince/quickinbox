import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
	highlightParts,
	highlightTerms,
	isEmptySearch,
	parseSearchQuery,
	searchSnippet
} from './search-query';

describe('parseSearchQuery', () => {
	test('splits plain words so they match in any order', () => {
		const query = parseSearchQuery('  invoice   nila ');
		assert.deepEqual(query.terms, [
			{ value: 'invoice', negate: false },
			{ value: 'nila', negate: false }
		]);
	});

	test('keeps quoted phrases together and honours exclusions', () => {
		const query = parseSearchQuery('"board meeting" -newsletter');
		assert.deepEqual(query.terms, [
			{ value: 'board meeting', negate: false },
			{ value: 'newsletter', negate: true }
		]);
	});

	test('reads operators', () => {
		const query = parseSearchQuery(
			'from:sam to:"ada lovelace" subject:plans filename:pdf has:attachment is:unread is:starred in:sent after:2026/1/5 before:2026-02-01'
		);
		assert.deepEqual(query.from, [{ value: 'sam', negate: false }]);
		assert.deepEqual(query.to, [{ value: 'ada lovelace', negate: false }]);
		assert.deepEqual(query.subject, [{ value: 'plans', negate: false }]);
		assert.deepEqual(query.filename, [{ value: 'pdf', negate: false }]);
		assert.equal(query.hasAttachment, true);
		assert.equal(query.unread, true);
		assert.equal(query.starred, true);
		assert.equal(query.folder, 'sent');
		assert.equal(query.after, '2026-01-05');
		assert.equal(query.before, '2026-02-01');
		assert.deepEqual(query.terms, []);
	});

	test('treats unknown prefixes, bad dates and URLs as text', () => {
		const query = parseSearchQuery('Re: https://nila.rw after:soon in:nowhere');
		assert.deepEqual(
			query.terms.map((term) => term.value),
			['Re:', 'https://nila.rw', 'after:soon', 'in:nowhere']
		);
		assert.equal(query.after, null);
		assert.equal(query.folder, null);
	});

	test('is:read and negated operators flip the flag', () => {
		assert.equal(parseSearchQuery('is:read').unread, false);
		assert.equal(parseSearchQuery('-has:attachment').hasAttachment, false);
		assert.equal(parseSearchQuery('-from:noreply').from[0].negate, true);
	});

	test('empty input is an empty search', () => {
		assert.equal(isEmptySearch(parseSearchQuery('')), true);
		assert.equal(isEmptySearch(parseSearchQuery('is:unread')), false);
	});
});

describe('highlighting', () => {
	test('collects positive words, longest first', () => {
		assert.deepEqual(highlightTerms(parseSearchQuery('nil from:Fabrice -spam "nila mail"')), [
			'nila mail',
			'fabrice',
			'nil'
		]);
	});

	test('splits text into matching runs case-insensitively', () => {
		assert.deepEqual(highlightParts('Your Nila invoice', ['nila', 'invoice']), [
			{ text: 'Your ', hit: false },
			{ text: 'Nila', hit: true },
			{ text: ' ', hit: false },
			{ text: 'invoice', hit: true }
		]);
	});

	test('escapes regex characters in terms', () => {
		assert.deepEqual(highlightParts('cost (USD)', ['(usd)']), [
			{ text: 'cost ', hit: false },
			{ text: '(USD)', hit: true }
		]);
	});

	test('snippets centre on the first hit', () => {
		const body = `${'filler '.repeat(60)}the withdrawal was initiated today ${'tail '.repeat(60)}`;
		const snippet = searchSnippet(body, ['withdrawal'], 80);
		assert.ok(snippet?.startsWith('…'));
		assert.ok(snippet?.includes('withdrawal was initiated'));
		assert.ok(snippet?.endsWith('…'));
		assert.equal(searchSnippet('nothing here', ['absent']), null);
	});
});
