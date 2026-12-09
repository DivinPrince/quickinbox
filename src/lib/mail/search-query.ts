/**
 * Mail search syntax, shared by the server (to build SQL) and the client (to
 * show what was searched and highlight matches).
 *
 * Plain words must all appear somewhere in the message, in any order and in
 * any field: sender, recipients, subject, body or attachment name. Quotes keep
 * a phrase together and a leading `-` excludes a word. Operators narrow it:
 *
 *   from:sam  to:ada  subject:invoice  filename:pdf
 *   has:attachment  is:unread  is:read  is:starred
 *   in:inbox|sent|archive|drafts|starred|trash|spam|anywhere
 *   after:2026-01-31  before:2026/02/28
 */

export type SearchFolder =
	| 'inbox'
	| 'sent'
	| 'archive'
	| 'drafts'
	| 'starred'
	| 'trash'
	| 'spam'
	| 'anywhere';

export type SearchTerm = { value: string; negate: boolean };

export type SearchQuery = {
	/** Free text, each matched against every searchable field. */
	terms: SearchTerm[];
	from: SearchTerm[];
	to: SearchTerm[];
	subject: SearchTerm[];
	filename: SearchTerm[];
	hasAttachment: boolean | null;
	unread: boolean | null;
	starred: boolean | null;
	folder: SearchFolder | null;
	/** Inclusive lower bound, `YYYY-MM-DD`. */
	after: string | null;
	/** Exclusive upper bound, `YYYY-MM-DD`. */
	before: string | null;
};

const FOLDERS: Record<string, SearchFolder> = {
	inbox: 'inbox',
	sent: 'sent',
	archive: 'archive',
	archived: 'archive',
	drafts: 'drafts',
	draft: 'drafts',
	starred: 'starred',
	trash: 'trash',
	bin: 'trash',
	spam: 'spam',
	junk: 'spam',
	anywhere: 'anywhere',
	all: 'anywhere'
};

const TOKEN = /(-?)(?:([a-z]+):)?(?:"([^"]*)"?|(\S+))/gi;

function emptyQuery(): SearchQuery {
	return {
		terms: [],
		from: [],
		to: [],
		subject: [],
		filename: [],
		hasAttachment: null,
		unread: null,
		starred: null,
		folder: null,
		after: null,
		before: null
	};
}

function parseDate(value: string): string | null {
	const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value.trim());
	if (!match) return null;
	const [, y, m, d] = match;
	const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
	const date = new Date(`${iso}T00:00:00Z`);
	return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso ? null : iso;
}

export function parseSearchQuery(input: string | null | undefined): SearchQuery {
	const query = emptyQuery();
	const text = (input ?? '').trim();
	if (!text) return query;

	for (const match of text.matchAll(TOKEN)) {
		const negate = match[1] === '-';
		const key = match[2]?.toLowerCase() ?? null;
		const quoted = match[3] !== undefined;
		const value = (quoted ? match[3] : match[4] ?? '').trim();
		const term = { value, negate };

		const asText = () => {
			// Unknown `word:` prefixes (URLs, "Re:", times) are ordinary text.
			const raw = key ? `${match[2]}:${value}` : value;
			if (raw && raw !== '-') query.terms.push({ value: raw, negate });
		};

		if (!key) {
			asText();
			continue;
		}
		if (!value) {
			asText();
			continue;
		}

		switch (key) {
			case 'from':
				query.from.push(term);
				break;
			case 'to':
			case 'cc':
				query.to.push(term);
				break;
			case 'subject':
				query.subject.push(term);
				break;
			case 'filename':
			case 'file':
				query.filename.push(term);
				break;
			case 'has': {
				const v = value.toLowerCase();
				if (v.startsWith('attachment') || v === 'file' || v === 'files') query.hasAttachment = !negate;
				else asText();
				break;
			}
			case 'is': {
				const v = value.toLowerCase();
				if (v === 'unread') query.unread = !negate;
				else if (v === 'read') query.unread = negate;
				else if (v === 'starred' || v === 'star') query.starred = !negate;
				else asText();
				break;
			}
			case 'in': {
				const folder = FOLDERS[value.toLowerCase()];
				if (folder && !negate) query.folder = folder;
				else asText();
				break;
			}
			case 'after':
			case 'since': {
				const date = parseDate(value);
				if (date) query.after = date;
				else asText();
				break;
			}
			case 'before':
			case 'until': {
				const date = parseDate(value);
				if (date) query.before = date;
				else asText();
				break;
			}
			default:
				asText();
		}
	}

	return query;
}

export function isEmptySearch(query: SearchQuery): boolean {
	return (
		query.terms.length === 0 &&
		query.from.length === 0 &&
		query.to.length === 0 &&
		query.subject.length === 0 &&
		query.filename.length === 0 &&
		query.hasAttachment === null &&
		query.unread === null &&
		query.starred === null &&
		query.folder === null &&
		query.after === null &&
		query.before === null
	);
}

/** Words worth highlighting in results: everything searched for, not excluded. */
export function highlightTerms(query: SearchQuery): string[] {
	const words = [...query.terms, ...query.from, ...query.to, ...query.subject]
		.filter((term) => !term.negate)
		.map((term) => term.value.trim())
		.filter((value) => value.length > 0);
	return [...new Set(words.map((word) => word.toLowerCase()))].sort((a, b) => b.length - a.length);
}

export type HighlightPart = { text: string; hit: boolean };

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits `text` into plain and matching runs, case-insensitively. */
export function highlightParts(text: string, terms: string[]): HighlightPart[] {
	if (!text || terms.length === 0) return [{ text, hit: false }];
	const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
	const parts: HighlightPart[] = [];
	let last = 0;
	for (const match of text.matchAll(pattern)) {
		const start = match.index ?? 0;
		if (match[0].length === 0) continue;
		if (start > last) parts.push({ text: text.slice(last, start), hit: false });
		parts.push({ text: match[0], hit: true });
		last = start + match[0].length;
	}
	if (last < text.length) parts.push({ text: text.slice(last), hit: false });
	return parts.length ? parts : [{ text, hit: false }];
}

/**
 * A short excerpt of `text` centred on the first search hit, so a result shows
 * why it matched even when the word is deep in the message. Null when no term
 * appears.
 */
export function searchSnippet(text: string | null | undefined, terms: string[], width = 160): string | null {
	if (!text || terms.length === 0) return null;
	const flat = text.replace(/\s+/g, ' ').trim();
	const lower = flat.toLowerCase();
	let at = -1;
	let length = 0;
	for (const term of terms) {
		const index = lower.indexOf(term);
		if (index !== -1 && (at === -1 || index < at)) {
			at = index;
			length = term.length;
		}
	}
	if (at === -1) return null;
	const lead = Math.max(0, Math.floor((width - length) / 3));
	let start = Math.max(0, at - lead);
	if (start > 0) {
		const space = flat.indexOf(' ', start);
		if (space !== -1 && space < at) start = space + 1;
	}
	const end = Math.min(flat.length, start + width);
	return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}
