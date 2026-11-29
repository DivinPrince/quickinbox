/**
 * D1's `datetime('now')` stores UTC as `YYYY-MM-DD HH:MM:SS`, with no zone.
 * `new Date()` reads that form as local time, which shifts every stamp by the
 * viewer's UTC offset, so a timestamp without a zone is read as UTC here.
 */
export function parseTimestamp(value: string): Date | null {
	const trimmed = value.trim();
	const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed);
	const date = new Date(zoneless ? `${trimmed.replace(' ', 'T')}Z` : trimmed);
	return Number.isNaN(date.getTime()) ? null : date;
}
