<script lang="ts">
	import type { Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/stores';
	import { initials, participantName, viewFromLocation } from '$lib/mail/folders';
	import { highlightParts, highlightTerms, parseSearchQuery } from '$lib/mail/search-query';
	import { formatRelativeDate } from '$lib/utils/date';
	import { t } from '$lib/i18n';
	import type { MailboxPage, ThreadSummary } from '$lib/types';
	import Icon from '../icons/Icon.svelte';

	let { onClose, initialQuery = '' }: { onClose: () => void; initialQuery?: string } = $props();

	type NavItem = { kind: 'nav'; href: string; icon: string; label: string };
	type SearchItem = { kind: 'search'; query: string };
	type RecentItem = { kind: 'recent'; query: string };
	type ResultItem = { kind: 'thread'; thread: ThreadSummary };
	type Item = NavItem | SearchItem | RecentItem | ResultItem;

	const RECENT_KEY = 'nila-mail:recent-searches';
	const RESULT_LIMIT = 8;

	const nav = $derived<NavItem[]>([
		{ kind: 'nav', href: '/inbox?compose=1', icon: 'PencilCompose', label: t('nav.compose') },
		{ kind: 'nav', href: '/inbox', icon: 'Inbox', label: t('nav.inbox') },
		{ kind: 'nav', href: '/drafts', icon: 'Folder', label: t('nav.drafts') },
		{ kind: 'nav', href: '/sent', icon: 'Plane2', label: t('nav.sent') },
		{ kind: 'nav', href: '/archive', icon: 'Archive', label: t('nav.archive') },
		{ kind: 'nav', href: '/spam', icon: 'Danger', label: t('nav.spam') },
		{ kind: 'nav', href: '/trash', icon: 'Bin', label: t('nav.bin') },
		{ kind: 'nav', href: '/starred', icon: 'Star2', label: t('nav.starred') },
		{ kind: 'nav', href: '/settings/labels', icon: 'Tag', label: t('nav.labels') },
		{ kind: 'nav', href: '/settings/general', icon: 'SettingsGear', label: t('nav.settings') }
	]);

	/** Operators people forget exist; clicking one adds it to the query. */
	const tips = $derived([
		{ insert: 'from:', label: t('search.tip.from') },
		{ insert: 'to:', label: t('search.tip.to') },
		{ insert: 'subject:', label: t('search.tip.subject') },
		{ insert: 'has:attachment ', label: t('search.tip.attachment') },
		{ insert: 'is:unread ', label: t('search.tip.unread') },
		{ insert: 'is:starred ', label: t('search.tip.starred') },
		{ insert: 'in:sent ', label: t('search.tip.sent') },
		{ insert: 'after:2026-01-01 ', label: t('search.tip.after') },
		{ insert: '""', label: t('search.tip.phrase') },
		{ insert: '-', label: t('search.tip.exclude') },
		{ insert: 'in:anywhere ', label: t('search.tip.anywhere') }
	]);

	// The palette opens fresh each time, so seed from the prop once.
	// svelte-ignore state_referenced_locally
	let query = $state(initialQuery);
	let active = $state(0);
	let results = $state<ThreadSummary[]>([]);
	let total = $state(0);
	let searching = $state(false);
	let recent = $state<string[]>(readRecent());
	let inputEl: HTMLInputElement | undefined = $state();
	let listEl: HTMLDivElement | undefined = $state();

	function readRecent(): string[] {
		try {
			const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as unknown;
			return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string').slice(0, 6) : [];
		} catch {
			return [];
		}
	}

	function remember(q: string) {
		recent = [q, ...recent.filter((entry) => entry.toLowerCase() !== q.toLowerCase())].slice(0, 6);
		try {
			localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
		} catch {
			// Private mode or blocked storage: recents just don't persist.
		}
	}

	function forgetRecent() {
		recent = [];
		try {
			localStorage.removeItem(RECENT_KEY);
		} catch {
			// Nothing to clear.
		}
	}

	$effect(() => {
		if (!inputEl) return;
		inputEl.focus();
		inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
	});

	$effect(() => {
		const q = query.trim();
		if (q.length < 2) {
			results = [];
			total = 0;
			searching = false;
			return;
		}
		searching = true;
		const controller = new AbortController();
		const handle = window.setTimeout(() => {
			void fetch(`/api/mail?q=${encodeURIComponent(q)}&limit=${RESULT_LIMIT}`, { signal: controller.signal })
				.then(async (response) => {
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const body = (await response.json()) as MailboxPage;
					results = body.threads ?? [];
					total = body.total ?? results.length;
				})
				.catch((error: unknown) => {
					if ((error as Error).name === 'AbortError') return;
					results = [];
					total = 0;
				})
				.finally(() => {
					if (!controller.signal.aborted) searching = false;
				});
		}, 150);
		return () => {
			controller.abort();
			window.clearTimeout(handle);
		};
	});

	const view = $derived(viewFromLocation($page.url.pathname, $page.url.searchParams));
	const terms = $derived(highlightTerms(parseSearchQuery(query)));
	const trimmed = $derived(query.trim());

	const matchingNav = $derived(
		trimmed ? nav.filter((item) => item.label.toLowerCase().includes(trimmed.toLowerCase())) : nav
	);

	/** Everything Enter and the arrow keys can reach, in display order. */
	const items = $derived.by((): Item[] => {
		if (!trimmed) return [...recent.map((q): RecentItem => ({ kind: 'recent', query: q })), ...nav];
		return [
			{ kind: 'search', query: trimmed },
			...results.map((thread): ResultItem => ({ kind: 'thread', thread })),
			...matchingNav
		];
	});

	$effect(() => {
		void trimmed;
		active = 0;
	});

	$effect(() => {
		if (active >= items.length) active = 0;
	});

	$effect(() => {
		const el = listEl?.querySelector<HTMLElement>(`[data-index="${active}"]`);
		el?.scrollIntoView({ block: 'nearest' });
	});

	function searchUrl(q: string, threadId?: string): string {
		const params = new URLSearchParams({ q });
		if (threadId) params.set('thread', threadId);
		return `/inbox?${params.toString()}`;
	}

	function run(item: Item) {
		switch (item.kind) {
			case 'nav':
				void goto(item.href);
				break;
			case 'search':
				remember(item.query);
				void goto(searchUrl(item.query));
				break;
			case 'recent':
				query = item.query;
				remember(item.query);
				void goto(searchUrl(item.query));
				break;
			case 'thread':
				remember(trimmed);
				void goto(
					item.thread.is_draft
						? `/inbox?compose=1&draft=${encodeURIComponent(item.thread.latest_id)}`
						: searchUrl(trimmed, item.thread.latest_id)
				);
				break;
		}
		onClose();
	}

	function insert(text: string) {
		const base = query.length && !query.endsWith(' ') ? `${query} ` : query;
		query = `${base}${text}`;
		inputEl?.focus();
		// Leave the caret inside quotes so the phrase can be typed.
		const caret = text === '""' ? query.length - 1 : query.length;
		requestAnimationFrame(() => inputEl?.setSelectionRange(caret, caret));
	}

	function onKey(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			if (query) query = '';
			else onClose();
			return;
		}
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			active = items.length === 0 ? 0 : (active + 1) % items.length;
			return;
		}
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			active = items.length === 0 ? 0 : (active - 1 + items.length) % items.length;
			return;
		}
		if (event.key === 'Enter') {
			event.preventDefault();
			const item = items[active];
			if (item) run(item);
		}
	}

	const indexOf = (item: Item) => items.indexOf(item);
</script>

{#snippet marked(text: string)}
	{#each highlightParts(text, terms) as part, index (index)}
		{#if part.hit}<mark class="z-hit">{part.text}</mark>{:else}{part.text}{/if}
	{/each}
{/snippet}

{#snippet option(item: Item, children: Snippet, extraClass = '')}
	{@const index = indexOf(item)}
	<button
		type="button"
		class="z-palette-item {extraClass}"
		class:active={index === active}
		data-index={index}
		role="option"
		aria-selected={index === active}
		onmouseenter={() => (active = index)}
		onclick={() => run(item)}
	>
		{@render children()}
	</button>
{/snippet}

<div
	class="z-palette-scrim"
	role="presentation"
	onclick={(event) => {
		if (event.target === event.currentTarget) onClose();
	}}
>
	<div class="z-palette" role="dialog" aria-modal="true" aria-label={t('search.title')} tabindex="-1" onkeydown={onKey}>
		<div class="z-palette-head">
			<Icon name="Search" size={16} />
			<input
				bind:this={inputEl}
				bind:value={query}
				placeholder={t('search.placeholder')}
				role="combobox"
				aria-expanded="true"
				aria-controls="z-palette-list"
				aria-autocomplete="list"
				spellcheck="false"
				autocomplete="off"
			/>
			{#if searching}
				<span class="z-spinner" aria-label={t('search.searching')}></span>
			{/if}
			{#if query}
				<button type="button" class="z-palette-clear" aria-label={t('search.clear')} onclick={() => { query = ''; inputEl?.focus(); }}>
					<Icon name="X" size={12} />
				</button>
			{/if}
			<kbd class="z-palette-esc">esc</kbd>
		</div>

		<div class="z-palette-list" id="z-palette-list" role="listbox" bind:this={listEl}>
			{#if !trimmed}
				{#if recent.length}
					<div class="z-palette-section">
						<span>{t('search.recent')}</span>
						<button type="button" class="z-palette-section-action" onclick={forgetRecent}>{t('search.clearRecent')}</button>
					</div>
					{#each items.filter((item) => item.kind === 'recent') as item (item.kind === 'recent' ? item.query : '')}
						{#snippet body()}
							<Icon name="Clock" size={14} />
							<span class="z-palette-label">{item.kind === 'recent' ? item.query : ''}</span>
						{/snippet}
						{@render option(item, body)}
					{/each}
				{/if}

				<div class="z-palette-section"><span>{t('search.tips')}</span></div>
				<div class="z-palette-tips">
					{#each tips as tip (tip.insert)}
						<button type="button" class="z-palette-tip" title={tip.label} onclick={() => insert(tip.insert)}>
							<code>{tip.insert.trim()}</code>
							<span>{tip.label}</span>
						</button>
					{/each}
				</div>
			{:else}
				{#each items.filter((item) => item.kind === 'search') as item (item.kind)}
					{#snippet body()}
						<Icon name="Mail" size={14} />
						<span class="z-palette-label">{t('search.searchAll', { query: trimmed })}</span>
						<kbd class="z-palette-enter">↵</kbd>
					{/snippet}
					{@render option(item, body, 'z-palette-primary')}
				{/each}

				{#if results.length || (searching && trimmed.length >= 2)}
					<div class="z-palette-section">
						<span>{t('search.messages')}</span>
						{#if results.length && total > results.length}
							<span class="z-palette-section-meta">{results.length} / {total}</span>
						{/if}
					</div>
				{/if}
				{#if searching && results.length === 0}
					{#each [0, 1, 2] as placeholder (placeholder)}
						<div class="z-row-skeleton z-palette-skeleton" aria-hidden="true">
							<span class="z-avatar"></span>
							<span class="z-skeleton-lines"><span></span><span></span></span>
						</div>
					{/each}
				{:else if !searching && trimmed.length >= 2 && results.length === 0}
					<p class="z-palette-empty">{t('search.noResults', { query: trimmed })}</p>
				{/if}
				{#each items.filter((item) => item.kind === 'thread') as item (item.kind === 'thread' ? item.thread.thread_id : '')}
					{#if item.kind === 'thread'}
						{@const name = participantName(item.thread.participants, view, $page.data.locale)}
						{#snippet body()}
							<span class="z-avatar">{initials(name)}</span>
							<span class="z-palette-result">
								<span class="z-palette-result-top">
									<span class="z-palette-result-name" class:unread={!item.thread.is_read}>{@render marked(name)}</span>
									<span class="z-palette-result-date">{formatRelativeDate(item.thread.created_at, $page.data.locale)}</span>
								</span>
								<span class="z-palette-result-subject">
									{@render marked(item.thread.subject || t('mailbox.noSubject'))}
									{#if item.thread.has_attachments}<Icon name="Paper" size={11} />{/if}
								</span>
								{#if item.thread.snippet || item.thread.preview}
									<span class="z-palette-result-snippet">{@render marked(item.thread.snippet || item.thread.preview)}</span>
								{/if}
							</span>
						{/snippet}
						{@render option(item, body, 'z-palette-thread')}
					{/if}
				{/each}
			{/if}

			{#if matchingNav.length}
				<div class="z-palette-section"><span>{t('search.goTo')}</span></div>
				{#each matchingNav as item (item.href)}
					{#snippet body()}
						<Icon name={item.icon} size={14} />
						<span class="z-palette-label">{item.label}</span>
					{/snippet}
					{@render option(item, body)}
				{/each}
			{/if}
		</div>
	</div>
</div>
