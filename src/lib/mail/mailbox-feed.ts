/**
 * Endless scrolling for a mailbox list. The server renders the first page; the
 * client fetches older pages by cursor and keeps them across live refreshes.
 */
import type { MailboxFilters, MailboxView, ThreadSummary } from '$lib/types';

/**
 * Identifies which list is showing; a new key means start over from the top.
 * Built from the loaded data's own filters rather than the URL, which can lag
 * a navigation by a tick, and which also changes for what is merely open.
 */
export function feedKey(view: MailboxView, filters: MailboxFilters): string {
	return JSON.stringify([
		view,
		filters.q,
		filters.unreadOnly,
		filters.starredOnly,
		filters.attachmentsOnly,
		filters.addressId,
		filters.category,
		filters.labelId
	]);
}

/** `/api/mail` request for the page after `cursor`, with the same filters. */
export function nextPageUrl(
	view: MailboxView,
	url: URL,
	filters: MailboxFilters,
	cursor: string,
	limit = 30
): string {
	const params = new URLSearchParams({ view, cursor, limit: String(limit) });
	if (filters.q) params.set('q', filters.q);
	if (filters.unreadOnly) params.set('unread', '1');
	if (filters.starredOnly) params.set('starred', '1');
	if (filters.attachmentsOnly) params.set('attachments', '1');
	if (filters.addressId) params.set('address', filters.addressId);
	if (filters.labelId) params.set('label', filters.labelId);
	// Only an explicit tab narrows the list; the server applies the default.
	const category = url.searchParams.get('category');
	if (category) params.set('category', category);
	return `/api/mail?${params.toString()}`;
}

function sortKey(thread: ThreadSummary): number {
	const time = Date.parse(thread.created_at.includes('T') ? thread.created_at : `${thread.created_at.replace(' ', 'T')}Z`);
	return Number.isNaN(time) ? 0 : time;
}

/**
 * A refreshed first page replaces the top of the list. Older rows already
 * loaded below it stay, minus anything the new page now contains (a thread
 * that got a reply moves up rather than appearing twice).
 */
export function mergeRefresh(
	current: ThreadSummary[],
	first: ThreadSummary[],
	firstHasMore: boolean
): ThreadSummary[] {
	if (!firstHasMore || first.length === 0) return first;
	const onTop = new Set(first.map((thread) => thread.thread_id));
	const floor = sortKey(first[first.length - 1]);
	const tail = current.filter((thread) => !onTop.has(thread.thread_id) && sortKey(thread) <= floor);
	return [...first, ...tail];
}

/**
 * Applies a list action locally so rows beyond the first page, which a
 * refresh does not reload, reflect it straight away.
 */
export function applyLocalAction(
	items: ThreadSummary[],
	action: string,
	latestIds: string[],
	view: MailboxView,
	filters: Pick<MailboxFilters, 'unreadOnly' | 'starredOnly'>
): ThreadSummary[] {
	const ids = new Set(latestIds);
	const hit = (thread: ThreadSummary) => ids.has(thread.latest_id);

	const leaves =
		action === 'trash'
			? view !== 'trash'
			: action === 'restore' || action === 'delete'
				? true
				: action === 'archive'
					? view !== 'archive' && view !== 'starred' && view !== 'sent'
					: action === 'unarchive'
						? view === 'archive'
						: action === 'spam' || action === 'unspam'
							? true
							: action === 'unstar'
								? view === 'starred' || filters.starredOnly
								: action === 'read'
									? filters.unreadOnly
									: false;
	if (leaves) return items.filter((thread) => !hit(thread));

	const patch: Partial<ThreadSummary> | null =
		action === 'star'
			? { is_starred: true }
			: action === 'unstar'
				? { is_starred: false }
				: action === 'read'
					? { is_read: true }
					: action === 'unread'
						? { is_read: false }
						: null;
	return patch ? items.map((thread) => (hit(thread) ? { ...thread, ...patch } : thread)) : items;
}
