import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { formatFullDate, formatMailTime } from './date';
import { parseTimestamp } from './timestamp';

const originalTz = process.env.TZ;
function restoreTimezone() {
	if (originalTz === undefined) delete process.env.TZ;
	else process.env.TZ = originalTz;
}
const inZone = (tz: string) => {
	process.env.TZ = tz;
};
const spaced = (value: string) => value.replace(/\s/g, ' ');

describe('parseTimestamp', () => {
	afterEach(restoreTimezone);

	test("reads D1's zoneless datetime('now') form as UTC in any viewer timezone", () => {
		for (const tz of ['Australia/Brisbane', 'America/New_York', 'UTC']) {
			inZone(tz);
			assert.equal(parseTimestamp('2026-11-29 17:02:00')?.toISOString(), '2026-11-29T17:02:00.000Z', tz);
			assert.equal(parseTimestamp('2026-11-29T17:02:00')?.toISOString(), '2026-11-29T17:02:00.000Z', tz);
		}
	});

	test('keeps a timestamp that already names its zone', () => {
		inZone('Australia/Brisbane');
		assert.equal(parseTimestamp('2026-11-29T17:02:00.000Z')?.toISOString(), '2026-11-29T17:02:00.000Z');
		assert.equal(parseTimestamp('2026-11-29T17:02:00+10:00')?.toISOString(), '2026-11-29T07:02:00.000Z');
	});

	test('returns null for a value that is not a time', () => {
		assert.equal(parseTimestamp('not a date'), null);
		assert.equal(parseTimestamp(''), null);
	});
});

describe('mail dates in the viewer timezone', () => {
	afterEach(restoreTimezone);

	test('mail received at 17:02 UTC shows as 3:02 AM the next day in Brisbane', () => {
		inZone('Australia/Brisbane');
		assert.equal(spaced(formatMailTime('2026-11-29 17:02:00', 'en')), '3:02 AM');
		assert.equal(spaced(formatFullDate('2026-11-29 17:02:00', 'en')), 'Mon, Nov 30, 3:02 AM');
	});

	test('the same mail shows as 12:02 PM in New York', () => {
		inZone('America/New_York');
		assert.equal(spaced(formatMailTime('2026-11-29 17:02:00', 'en')), '12:02 PM');
	});
});

test('later tests inherit the original TZ setting', () => {
	assert.equal(process.env.TZ, originalTz);
});
