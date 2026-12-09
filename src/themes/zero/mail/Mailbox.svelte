<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/stores';
	import { formatRelativeDate } from '$lib/utils/date';
	import { runMailAction } from '$lib/mail/client';
	import { confirmIfPermanent } from '$lib/mail/confirm';
	import { initials, participantName } from '$lib/mail/folders';
	import { INBOX_CATEGORIES, categoryNavKey, categoryUnread } from '$lib/mail/categories';
	import { applyLocalAction, feedKey, mergeRefresh, nextPageUrl } from '$lib/mail/mailbox-feed';
	import { highlightParts, highlightTerms, parseSearchQuery } from '$lib/mail/search-query';
	import { plural, t } from '$lib/i18n';
	import Tooltip from '$lib/components/Tooltip.svelte';
	import LabelChip from '$lib/components/LabelChip.svelte';
	import type {
		MailboxCounts,
		MailboxFilters,
		MailboxPage,
		MailboxView,
		ThreadSummary
	} from '$lib/types';
	import Icon from '../icons/Icon.svelte';
	import ThreadPane from './ThreadPane.svelte';

	let {
		view,
		mailbox,
		filters
	}: {
		view: MailboxView;
		mailbox: MailboxPage;
		filters: MailboxFilters;
	} = $props();

	let selected = $state<string[]>([]);
	let items = $state<ThreadSummary[]>([]);
	let refreshing = $state(false);
	let isMac = $state(true);
	let viewsOpen = $state(false);

	// Endless list: the server renders the first page, older pages load by
	// cursor as the user nears the bottom, one page ahead of where they are.
	let nextCursor = $state<string | null>(null);
	let loadingMore = $state(false);
	let loadError = $state(false);
	let rowsEl: HTMLDivElement | undefined = $state();
	let sentinel: HTMLDivElement | undefined = $state();
	let observer: IntersectionObserver | null = null;
	let listKey = '';
	let prefetched: { cursor: string; request: Promise<MailboxPage> } | null = null;

	$effect(() => {
		const next = mailbox.threads;
		const cursor = mailbox.nextCursor ?? null;
		const key = feedKey(view, filters);
		untrack(() => {
			const sameList = key === listKey;
			listKey = key;
			if (sameList && items.length > next.length) {
				// A live refresh or an action: refresh the top, keep what was loaded below.
				const merged = mergeRefresh(items, next, Boolean(cursor));
				if (merged.length === next.length) setCursor(cursor);
				items = merged;
			} else {
				items = next;
				loadError = false;
				setCursor(cursor);
				// After render: scroll anchoring would otherwise hold the old position
				// when rows from the previous list reappear.
				if (!sameList) void tick().then(() => rowsEl?.scrollTo({ top: 0 }));
			}
			const ids = new Set(items.map((thread) => thread.thread_id));
			selected = selected.filter((id) => ids.has(id));
		});
	});

	function setCursor(cursor: string | null) {
		if (cursor !== nextCursor) prefetched = null;
		nextCursor = cursor;
		// Wait a tick: the page URL (read for the category tab) can lag new data.
		if (cursor) void tick().then(() => nextCursor === cursor && prefetch(cursor));
	}

	function requestPage(cursor: string): Promise<MailboxPage> {
		return fetch(nextPageUrl(view, $page.url, filters, cursor)).then(async (response) => {
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return (await response.json()) as MailboxPage;
		});
	}

	function prefetch(cursor: string) {
		if (prefetched?.cursor === cursor) return;
		const request = requestPage(cursor);
		request.catch(() => {
			if (prefetched?.request === request) prefetched = null;
		});
		prefetched = { cursor, request };
	}

	async function loadMore() {
		if (loadingMore || !nextCursor) return;
		const cursor = nextCursor;
		const key = listKey;
		loadingMore = true;
		loadError = false;
		try {
			const ahead = prefetched?.cursor === cursor ? prefetched.request : null;
			prefetched = null;
			const next = await (ahead ?? requestPage(cursor)).catch(() => requestPage(cursor));
			if (key !== listKey || cursor !== nextCursor) return;
			const have = new Set(items.map((thread) => thread.thread_id));
			items = [...items, ...next.threads.filter((thread) => !have.has(thread.thread_id))];
			setCursor(next.nextCursor ?? null);
		} catch {
			loadError = true;
		} finally {
			loadingMore = false;
			// If the new rows still don't reach the bottom margin, keep going.
			await tick();
			if (observer && sentinel) {
				observer.unobserve(sentinel);
				observer.observe(sentinel);
			}
		}
	}

	$effect(() => {
		if (!sentinel || !rowsEl) return;
		const watcher = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting) && !loadError) void loadMore();
			},
			// Start loading well before the last row comes into view.
			{ root: rowsEl, rootMargin: '0px 0px 1600px 0px' }
		);
		watcher.observe(sentinel);
		observer = watcher;
		return () => {
			watcher.disconnect();
			if (observer === watcher) observer = null;
		};
	});

	const search = $derived(parseSearchQuery(filters.q));
	const terms = $derived(highlightTerms(search));

	// The header box is a real input: the list follows what is typed, and the
	// query stays in the box after searching.
	let searchText = $state('');
	let searchInput: HTMLInputElement | undefined = $state();
	let searchTimer = 0;

	$effect(() => {
		const q = filters.q;
		untrack(() => {
			// Don't overwrite what the user is in the middle of typing.
			if (document.activeElement !== searchInput) searchText = q;
		});
	});

	function applySearch(text: string) {
		window.clearTimeout(searchTimer);
		const q = text.trim();
		if (q === filters.q) return;
		const url = new URL($page.url);
		if (q) url.searchParams.set('q', q);
		else url.searchParams.delete('q');
		url.searchParams.delete('thread');
		url.searchParams.delete('page');
		void goto(`${url.pathname}?${url.searchParams.toString()}`.replace(/\?$/, ''), {
			keepFocus: true,
			noScroll: true,
			// Refining a search replaces history; starting or ending one adds to it.
			replaceState: Boolean(filters.q) && Boolean(q)
		});
	}

	function onSearchInput() {
		window.clearTimeout(searchTimer);
		const q = searchText.trim();
		if (q.length === 1) return;
		searchTimer = window.setTimeout(() => applySearch(searchText), 300);
	}

	function onSearchKey(event: KeyboardEvent) {
		if (event.key === 'Enter') {
			event.preventDefault();
			applySearch(searchText);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			if (searchText) clearSearch();
			else searchInput?.blur();
		}
	}

	function openSearch() {
		searchInput?.focus();
		searchInput?.select();
	}

	function clearSearch() {
		searchText = '';
		applySearch('');
	}

	$effect(() => {
		isMac = /Mac|iPhone|iPad/.test(navigator.platform);
	});

	const threadId = $derived($page.url.searchParams.get('thread'));
	const counts = $derived(($page.data.counts ?? null) as MailboxCounts | null);
	// A search spans every tab, so the tabs would only mislead.
	const showCategoryTabs = $derived(view === 'inbox' && !filters.labelId && !filters.q);
	const chip = $derived(
		filters.unreadOnly ? 'unread' : filters.starredOnly ? 'starred' : 'all'
	);
	let dark = $state(false);

	$effect(() => {
		dark = document.documentElement.dataset.theme === 'dark';
	});

	function setThread(id: string | null) {
		const url = new URL($page.url);
		if (id) url.searchParams.set('thread', id);
		else url.searchParams.delete('thread');
		void goto(`${url.pathname}?${url.searchParams.toString()}`.replace(/\?$/, ''), {
			keepFocus: true,
			noScroll: true,
			replaceState: true
		});
	}

	function markThreadRead(threadId: string) {
		items = filters.unreadOnly
			? items.filter((thread) => thread.thread_id !== threadId)
			: items.map((thread) =>
					thread.thread_id === threadId ? { ...thread, is_read: true } : thread
				);
		void invalidateAll();
	}

	function setChip(next: 'all' | 'unread' | 'starred') {
		const url = new URL($page.url);
		url.searchParams.delete('unread');
		url.searchParams.delete('starred');
		if (next === 'unread') url.searchParams.set('unread', '1');
		if (next === 'starred') url.searchParams.set('starred', '1');
		viewsOpen = false;
		void goto(`${url.pathname}?${url.searchParams.toString()}`.replace(/\?$/, ''));
	}

	function setCategory(category: (typeof INBOX_CATEGORIES)[number]) {
		const url = new URL($page.url);
		url.searchParams.delete('label');
		url.searchParams.delete('page');
		url.searchParams.delete('thread');
		if (category === 'primary') url.searchParams.delete('category');
		else url.searchParams.set('category', category);
		void goto(`${url.pathname}?${url.searchParams.toString()}`.replace(/\?$/, ''));
	}

	function toggleSidebar() {
		window.dispatchEvent(new Event('zero:toggle-sidebar'));
	}

	function openCompose() {
		window.dispatchEvent(new Event('zero:compose'));
	}

	function closeViews() {
		viewsOpen = false;
	}

	function onDocPointer(event: PointerEvent) {
		const target = event.target as HTMLElement | null;
		if (!target?.closest('.z-views')) closeViews();
	}

	const viewLabel = $derived(
		chip === 'unread' ? t('mailbox.unread') : chip === 'starred' ? t('nav.starred') : t('mailbox.views')
	);

	async function refresh() {
		refreshing = true;
		try {
			await invalidateAll();
		} finally {
			window.setTimeout(() => {
				refreshing = false;
			}, 280);
		}
	}

	async function act(action: string, ids: string[]) {
		if (!confirmIfPermanent(action, ids.length)) return;
		await runMailAction(action, ids);
		// Rows past the first page are not reloaded by a refresh, so update them here.
		items = applyLocalAction(items, action, ids, view, filters);
		await invalidateAll();
	}

	function onRowClick(thread: ThreadSummary, event: MouseEvent) {
		if (event.metaKey || event.ctrlKey || event.shiftKey) {
			selected = selected.includes(thread.thread_id)
				? selected.filter((id) => id !== thread.thread_id)
				: [...selected, thread.thread_id];
			return;
		}
		if (thread.is_draft) {
			const url = new URL($page.url);
			url.searchParams.set('compose', '1');
			url.searchParams.set('draft', thread.latest_id);
			void goto(`${url.pathname}?${url.searchParams.toString()}`);
			return;
		}
		setThread(thread.latest_id);
	}

	function onListKey(event: KeyboardEvent) {
		const target = event.target as HTMLElement | null;
		if (
			target &&
			(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
		) {
			return;
		}
		if (event.key === '/' && !event.metaKey && !event.ctrlKey) {
			event.preventDefault();
			openSearch();
			return;
		}
		const current = threadId ? items.find((thread) => thread.latest_id === threadId) : null;
		const ids = selected.length
			? (selected
					.map((id) => items.find((thread) => thread.thread_id === id)?.latest_id)
					.filter(Boolean) as string[])
			: current
				? [current.latest_id]
				: [];
		if (ids.length === 0) return;

		if (event.key === 'e') {
			event.preventDefault();
			if (view === 'spam') void act('unspam', ids);
			else void act(view === 'archive' ? 'unarchive' : 'archive', ids);
		} else if (event.key === 'd' || event.key === 'Backspace') {
			event.preventDefault();
			void act(view === 'trash' || view === 'spam' ? 'delete' : 'trash', ids);
		} else if (event.key === 's') {
			event.preventDefault();
			void act(current?.is_starred ? 'unstar' : 'star', ids);
		} else if (event.key === 'r' && !threadId) {
			event.preventDefault();
			void act('read', ids);
		} else if (event.key === 'u') {
			event.preventDefault();
			void act('unread', ids);
		} else if (event.key === '1') {
			setChip('all');
		} else if (event.key === '2') {
			setChip('unread');
		} else if (event.key === '3') {
			setChip('starred');
		} else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a') {
			event.preventDefault();
			selected = items.map((thread) => thread.thread_id);
		} else if (event.key === 'Escape') {
			selected = [];
			setThread(null);
		}
	}
</script>

<svelte:window onkeydown={onListKey} onpointerdown={onDocPointer} />

{#snippet marked(text: string)}
	{#if terms.length}
		{#each highlightParts(text, terms) as part, index (index)}
			{#if part.hit}<mark class="z-hit">{part.text}</mark>{:else}{part.text}{/if}
		{/each}
	{:else}
		{text}
	{/if}
{/snippet}

<div class="z-mail" class:reading={Boolean(threadId)}>
	<section class="z-panel z-list">
		<div class="z-list-head">
			<div class="z-list-tools">
				<Tooltip text={t('nav.toggleSidebar')}>
					<button type="button" class="z-icon-btn" aria-label={t('nav.toggleSidebar')} onclick={toggleSidebar}>
						<Icon name="PanelLeftOpen" size={16} />
					</button>
				</Tooltip>
				<label class="z-search" class:has-query={Boolean(searchText)}>
					<Icon name="Search" size={16} />
					<input
						bind:this={searchInput}
						bind:value={searchText}
						class="z-search-input"
						type="text"
						inputmode="search"
						enterkeyhint="search"
						autocomplete="off"
						spellcheck="false"
						placeholder={t('common.search')}
						aria-label={t('common.search')}
						oninput={onSearchInput}
						onkeydown={onSearchKey}
					/>
					{#if searchText}
						<button type="button" class="z-search-clear" aria-label={t('search.clear')} onclick={clearSearch}>
							<Icon name="X" size={12} />
						</button>
					{:else}
						<kbd>
							<span>{isMac ? '⌘' : 'Ctrl'}</span>
							<span>K</span>
						</kbd>
					{/if}
				</label>
				<div class="z-views">
					<button
						type="button"
						class="z-views-btn"
						aria-expanded={viewsOpen}
						aria-haspopup="menu"
						onclick={() => (viewsOpen = !viewsOpen)}
					>
						<span>{viewLabel}</span>
						<Icon name="ChevronDown" size={12} />
					</button>
					{#if viewsOpen}
						<div class="z-views-menu" role="menu">
							<button type="button" role="menuitemcheckbox" aria-checked={chip === 'all'} onclick={() => setChip('all')}>
								{t('mailbox.allMail')}
								{#if chip === 'all'}<Icon name="Check" size={14} />{/if}
							</button>
							<button type="button" role="menuitemcheckbox" aria-checked={chip === 'unread'} onclick={() => setChip('unread')}>
								{t('mailbox.unread')}
								{#if chip === 'unread'}<Icon name="Check" size={14} />{/if}
							</button>
							<button type="button" role="menuitemcheckbox" aria-checked={chip === 'starred'} onclick={() => setChip('starred')}>
								{t('nav.starred')}
								{#if chip === 'starred'}<Icon name="Check" size={14} />{/if}
							</button>
						</div>
					{/if}
				</div>
				<Tooltip text={t('common.refresh')}>
					<button
						type="button"
						class="z-icon-btn"
						class:spin={refreshing}
						aria-label={t('common.refresh')}
						onclick={refresh}
					>
						<Icon name="ArrowCircle" size={16} />
					</button>
				</Tooltip>
			</div>
			<div class="z-load-bar" class:on={refreshing}></div>
		</div>

		{#if showCategoryTabs}
			<nav class="z-category-tabs" aria-label={t('nav.inbox')}>
				{#each INBOX_CATEGORIES as category (category)}
					{@const unread = counts ? categoryUnread(counts, category) : 0}
					<button
						type="button"
						class="z-category-tab"
						class:active={filters.category === category}
						onclick={() => setCategory(category)}
					>
						{t(categoryNavKey(category))}
						{#if unread > 0}
							<span class="z-tab-unread">{unread > 99 ? '99+' : unread}</span>
						{/if}
					</button>
				{/each}
			</nav>
		{/if}

		<div class="z-chips">
			<button type="button" class="z-chip" class:active={chip === 'all'} data-chip="all" onclick={() => setChip('all')}>
				{t('mailbox.allMailChip')}
			</button>
			<button
				type="button"
				class="z-chip"
				class:active={chip === 'unread'}
				data-chip="unread"
				onclick={() => setChip('unread')}
			>
				{t('mailbox.unread')}
			</button>
			<button
				type="button"
				class="z-chip"
				class:active={chip === 'starred'}
				data-chip="starred"
				onclick={() => setChip('starred')}
			>
				{t('nav.starred')}
			</button>
		</div>

		{#if filters.q}
			<div class="z-search-summary" role="status">
				<span class="z-search-count">
					{plural($page.data.locale, 'search.resultCount', 'search.resultCountPlural', mailbox.total)}
				</span>
				<button type="button" class="z-search-edit" onclick={openSearch}>{t('search.edit')}</button>
				<button type="button" class="z-search-edit" onclick={clearSearch}>{t('search.clear')}</button>
			</div>
		{/if}

		<div class="z-rows" bind:this={rowsEl}>
			{#if items.length === 0 && filters.q}
				<div class="z-empty">
					<p class="z-empty-title">{t('search.noResults', { query: filters.q })}</p>
					<p class="z-empty-copy">{t('search.noResultsHint')}</p>
				</div>
			{:else if items.length === 0}
				<div class="z-empty">
					<img
						src={dark ? '/themes/zero/empty-state.svg' : '/themes/zero/empty-state-light.svg'}
						alt=""
					/>
					<p class="z-empty-title">{t('mailbox.empty.zero')}</p>
					<p class="z-empty-copy">
						{t('mailbox.empty.zeroHint')}
						<button type="button" class="z-empty-link" onclick={() => setChip('all')}>{t('mailbox.empty.clearFiltersLink')}</button>
					</p>
				</div>
			{:else}
				{#each items as thread (thread.thread_id)}
					{@const name = participantName(thread.participants, view, $page.data.locale)}
					<div
						class="z-row"
						class:selected={thread.latest_id === threadId || selected.includes(thread.thread_id)}
						class:unread={!thread.is_read}
						class:read={thread.is_read}
						role="button"
						tabindex="0"
						onclick={(event) => onRowClick(thread, event)}
						onkeydown={(event) => {
							if (event.key === 'Enter') onRowClick(thread, event as unknown as MouseEvent);
						}}
					>
						<div class="z-row-hover">
							<Tooltip text={thread.is_starred ? t('mailbox.unstar') : t('mailbox.star')}>
								<button
									type="button"
									aria-label={thread.is_starred ? t('mailbox.unstar') : t('mailbox.star')}
									onclick={(event) => {
										event.stopPropagation();
										void act(thread.is_starred ? 'unstar' : 'star', [thread.latest_id]);
									}}
								>
									<Icon name="Star2" class={thread.is_starred ? 'z-star-on' : ''} size={14} />
								</button>
							</Tooltip>
							<Tooltip text={view === 'spam' ? t('mailbox.notSpam') : view === 'archive' ? t('mailbox.moveToInbox') : t('nav.archive')}>
								<button
									type="button"
									aria-label={view === 'spam' ? t('mailbox.notSpam') : view === 'archive' ? t('mailbox.moveToInbox') : t('nav.archive')}
									onclick={(event) => {
										event.stopPropagation();
										void act(
											view === 'spam' ? 'unspam' : view === 'archive' ? 'unarchive' : 'archive',
											[thread.latest_id]
										);
									}}
								>
									<Icon name="Archive2" size={14} />
								</button>
							</Tooltip>
							{#if view === 'trash'}
								<Tooltip text={t('mailbox.restore')}>
									<button
										type="button"
										aria-label={t('mailbox.restore')}
										onclick={(event) => {
											event.stopPropagation();
											void act('restore', [thread.latest_id]);
										}}
									>
										<Icon name="Inbox" size={14} />
									</button>
								</Tooltip>
							{/if}
							<Tooltip text={view === 'trash' ? t('mailbox.deletePermanently') : t('nav.bin')}>
								<button
									type="button"
									class="danger"
									aria-label={view === 'trash' ? t('mailbox.deletePermanently') : t('nav.bin')}
									onclick={(event) => {
										event.stopPropagation();
										void act(view === 'trash' ? 'delete' : 'trash', [thread.latest_id]);
									}}
								>
									<Icon name="Trash" size={14} />
								</button>
							</Tooltip>
						</div>
						<span class="z-avatar">{initials(name)}</span>
						<span class="z-row-main">
							<span class="z-row-top">
								<span class="z-row-name">
									{@render marked(name)}
									{#if !thread.is_read && view !== 'sent'}
										<span class="z-unread-dot"></span>
									{/if}
									{#if thread.message_count > 1}
										<span class="z-row-count">[{thread.message_count}]</span>
									{/if}
									{#if thread.is_draft}
										<Icon name="PencilCompose" size={12} />
									{/if}
								</span>
								<span class="z-row-date">{formatRelativeDate(thread.created_at, $page.data.locale)}</span>
							</span>
							<span class="z-row-subject">
								{@render marked(thread.subject || t('mailbox.noSubject'))}
								{#if thread.has_attachments}
									<Icon name="Paper" size={12} />
								{/if}
							</span>
							{#if thread.labels?.length}
								<span class="z-row-labels">
									{#each thread.labels as label (label.id)}
										<LabelChip {label} />
									{/each}
								</span>
							{/if}
							{#if thread.snippet || thread.preview}
								<span class="z-row-preview">{@render marked(thread.snippet || thread.preview)}</span>
							{/if}
						</span>
					</div>
				{/each}
				<div class="z-feed-foot" bind:this={sentinel} aria-live="polite">
					{#if loadingMore}
						{#each [0, 1, 2] as placeholder (placeholder)}
							<div class="z-row-skeleton" aria-hidden="true">
								<span class="z-avatar"></span>
								<span class="z-skeleton-lines"><span></span><span></span></span>
							</div>
						{/each}
						<span class="z-visually-hidden">{t('mailbox.loadingMore')}</span>
					{:else if loadError}
						<span>{t('mailbox.loadMoreFailed')}</span>
						<button type="button" class="z-empty-link" onclick={() => void loadMore()}>{t('mailbox.retry')}</button>
					{:else if !nextCursor && items.length > 10}
						<span>{t('mailbox.endOfList')}</span>
					{/if}
				</div>
			{/if}
		</div>
	</section>

	<section class="z-panel z-read">
		<ThreadPane
			id={threadId}
			view={view}
			onClose={() => setThread(null)}
			onCompose={openCompose}
			onRead={markThreadRead}
		/>
	</section>
</div>
