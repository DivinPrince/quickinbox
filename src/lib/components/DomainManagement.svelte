<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/stores';
	import Icon from './Icon.svelte';
	import { plural, t } from '$lib/i18n';
	import type { Direction, SetupInspection, SetupOperation, SetupAction } from '$lib/domain-setup';
	import type { Domain, EmailProviderKind, MailAddress, User } from '$lib/types';
	import type { previewLegacyDomains } from '$lib/server/domain-import';

	let { domains, addresses, users, defaultProvider, legacyOutbound, legacy, worker }: {
		domains: Domain[]; addresses: MailAddress[]; users: User[];
		defaultProvider: EmailProviderKind; legacyOutbound: Record<string, EmailProviderKind>; legacy: boolean; worker: string | null;
	} = $props();
	const providers = ['nightmail', 'cloudflare', 'resend'] as const;
	const directions = ['inbound', 'outbound'] as const;
	let dialog = $state<HTMLDialogElement>(null!);
	let stage = $state<'add' | 'review' | 'import' | 'cutover'>('add');
	let hostname = $state('');
	let inbound = $state<EmailProviderKind>('nightmail');
	let outbound = $state<EmailProviderKind>('nightmail');
	let split = $state(false);
	let discovered = $state<{ view: SetupInspection; selection: { name: string; inbound: EmailProviderKind; outbound: EmailProviderKind } } | null>(null);
	let selected = $state<string | null>(null);
	let view = $state<SetupInspection | null>(null);
	let pendingChange = $state<{ direction: Direction; provider: EmailProviderKind } | null>(null);
	let approval = $state<{ id: string; name: string; operation: SetupOperation } | null>(null);
	let importPreview = $state<Awaited<ReturnType<typeof previewLegacyDomains>> | null>(null);
	let busy = $state(false);
	let error = $state('');
	let copied = $state('');
	let success = $state('');
	const domain = $derived(domains.find((item) => item.id === selected));
	let dialogOpen = $state(false);
	const providerName = (p: EmailProviderKind) => t(`provider.${p}`);
	const label = (key: string, params?: Record<string, string>) => t(`domainSetup.${key}`, params);
	const localOperation = (action: SetupAction) => ['activate-outbound', 'activate-outbound-manual', 'switch-inbound', 'switch-outbound', 'adopt-legacy', 'disconnect', 'reconnect'].includes(action);

	async function request(body: Record<string, unknown>) {
		const response = await fetch('/api/admin/domains', {
			method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
		});
		const data = await response.json();
		if (!response.ok) throw new Error(data.error ? label(data.error) : t('common.networkError'));
		return data;
	}

	async function act(work: () => Promise<void>) {
		if (busy) return;
		busy = true;
		error = ''; success = ''; copied = '';
		try { await work(); }
		catch (err) { error = err instanceof Error && err.name !== 'TypeError' ? err.message : t('common.networkError'); }
		finally { busy = false; }
	}

	function show(next: typeof stage) {
		stage = next;
		error = '';
		dialogOpen = true;
		if (!dialog.open) dialog.showModal();
	}

	function add() {
		hostname = ''; inbound = defaultProvider; outbound = defaultProvider; split = false; discovered = null;
		show('add');
	}

	async function saveDomain(event: SubmitEvent) {
		event.preventDefault();
		await act(async () => {
			if (!discovered) {
				const selection = { name: hostname, inbound, outbound: split ? outbound : inbound };
				const { view } = await request({ intent: 'discover', ...selection }) as { view: SetupInspection };
				discovered = { view, selection: { ...selection, name: view.name } };
				return;
			}
			const data = await request({ intent: 'add', ...discovered.selection });
			const id = data.domain.id;
			dialog.close();
			selected = id; pendingChange = null; view = null;
			await invalidateAll();
			await inspect(id);
		});
	}

	async function inspect(id: string, change = pendingChange) {
		const data = await request({ intent: 'inspect', domainId: id, ...(change ? { change } : {}) });
		view = change && view ? { ...view, [change.direction]: data.view[change.direction], operations: data.view.operations } : data.view;
		pendingChange = change;
		if (!change) await invalidateAll();
	}

	async function openDomain(id: string) {
		await act(async () => { selected = id; pendingChange = null; view = null; await inspect(id); });
	}

	async function preview(id: string, operation: SetupOperation) {
		await act(async () => {
			const data = await request({ intent: 'preview', domainId: id, action: operation.action,
				direction: pendingChange?.direction ?? operation.direction, provider: pendingChange?.provider });
			approval = data.approval;
			show('review');
		});
	}

	async function approve() {
		if (!selected || !approval) return;
		const id = selected;
		const operation = approval.operation.action;
		await act(async () => {
			await request({ intent: 'approve', domainId: id, approvalId: approval!.id });
			dialog.close();
			approval = null;
			if (localOperation(operation)) pendingChange = null;
			await invalidateAll();
			await inspect(id);
			success = label('applied');
		});
	}

	async function previewImport() {
		await act(async () => {
			const data = await request({ intent: 'preview-import' });
			importPreview = data.preview;
			show('import');
		});
	}

	async function applyImport() {
		await act(async () => {
			const data = await request({ intent: 'import', preview: importPreview });
			dialog.close(); importPreview = null;
			await invalidateAll();
			success = data.imported.skipped.length ? label('importSkipped', { names: data.imported.skipped.join(', ') }) : label('imported');
		});
	}

	async function copy(value: string) {
		try { await navigator.clipboard.writeText(value); copied = value; }
		catch { error = label('copyFailed'); }
	}

	function displayProvider(item: Domain, direction: Direction) {
		return direction === 'inbound' ? item.inbound_provider ?? (item.id.toLowerCase() === item.name ? 'cloudflare' : 'resend') :
			item.outbound_provider ?? legacyOutbound[item.id] ?? defaultProvider;
	}
</script>

{#snippet directionsPanel(inspection: SetupInspection, interactive: boolean, sendOnly: boolean)}
	<div class="steps">
		{#each directions as direction, index (direction)}
			{@const step = inspection[direction]}
			{#if direction === 'inbound' && sendOnly}
			<section class="step">
				<header class="line">
					<h3>{index + 1}. {label(direction)}</h3>
					<span class="pill good">{label('sendOnly')}</span>
				</header>
				<p>{label('sendOnlyHint')}</p>
			</section>
			{:else}
			<section class="step" class:conflict={step.state === 'conflict'}>
				<header class="line">
					<h3>{index + 1}. {label(direction)} · {providerName(step.provider)}</h3>
				<span class="pill" class:good={step.state === 'done'} class:warn={step.state === 'conflict' || step.state === 'permission'}>{label(['mxUnknown', 'mxConflict'].includes(step.reason) ? 'mxBadge' : `state.${step.state}`)}</span>
				</header>
				<p>{label(step.reason, { worker: worker ?? label('workerFallback') })}</p>
				{#if step.current.length && (step.state !== 'done' || pendingChange)}
					<div class="destinations">
						<div><strong>{label('current')}</strong>{#each step.current as target}<span>{target}</span>{/each}</div>
						{#if step.proposed.length}<div><strong>{label('proposed')}</strong>{#each step.proposed as target}<span>{target}</span>{/each}</div>{/if}
					</div>
				{/if}
				{#if step.records.length && step.state !== 'done'}
					<h4>{label('dnsRecords')}</h4>
					<ul class="records" aria-label={label('dnsRecords')}>
						{#each step.records as record}
							<li>
								<strong>{record.type}</strong>
								<span><small>{label('host')}</small><code>{record.name}</code></span>
								<span><small>{label('value')}</small><code>{record.value}</code></span>
								<span><small>{label('priority')}</small>{record.priority ?? '—'}</span>
								<span><small>TTL</small>{record.ttl === 1 || record.ttl === 'Auto' ? label('auto') : record.ttl ?? '—'}</span>
								<button class="btn-ghost" type="button" title={label('copyRecord')} onclick={() => copy([record.type, record.name, record.value, record.priority ?? '', record.ttl ?? ''].join('\t'))}>{label('copy')}</button>
							</li>
						{/each}
					</ul>
				{/if}
				{#if interactive}
					<div class="actions">
						<a href={step.url} target="_blank" rel="noopener noreferrer" class="btn-ghost"><Icon name="external-link-line" size={14} /> {label('openProvider')}</a>
						{#if direction === 'inbound' && (step.reason === 'resendWebhook' || step.reason === 'nightmailWebhook')}
							<a href={step.reason === 'resendWebhook' ? 'https://resend.com/webhooks' : 'https://nightmail.dev/docs/tags/inbound-webhooks.md'} target="_blank" rel="noopener noreferrer" class="btn-ghost">{label('openWebhook')}</a>
						{/if}
						{#if step.records.length && step.state !== 'done' && inspection.authority?.url}
							<a href={inspection.authority.url} target="_blank" rel="noopener noreferrer" class="btn-ghost">{label('openDns')}</a>
						{/if}
						{#if direction === 'inbound' && step.state === 'conflict' && ['mxConflict', 'mxUnknown', 'cfRuleConflict'].includes(step.reason)}
							<button class="btn-ghost" type="button" onclick={() => show('cutover')}>{label('reviewCutover')}</button>
						{/if}
						{#each inspection.operations.filter((op) => op.direction === direction) as op (op.action)}
							<button class="btn-ghost action" type="button" disabled={busy} onclick={() => selected && preview(selected, op)}>{label(`operation.${op.action}`)}</button>
						{/each}
					</div>
				{/if}
			</section>
			{/if}
		{/each}
	</div>
{/snippet}

<section class="surface-lg domains" aria-labelledby="domain-management-title">
	<div class="line">
		<h2 id="domain-management-title"><Icon name="global-line" size={18} /> {t('nav.domains')}</h2>
		<div class="actions">
			{#if legacy}<button class="btn-ghost" type="button" disabled={busy} onclick={previewImport}>{label('legacy')}</button>{/if}
			<button class="btn-primary" type="button" disabled={busy} onclick={add}><Icon name="add-line" size={16} /> {label('add')}</button>
		</div>
	</div>
	<p>{label('subtitle')}</p>
	{#if !dialogOpen && error}<p class="error" role="alert">{error}</p>{/if}
	{#if success}<p class="success" role="status">{success}</p>{/if}
	{#if copied && !dialogOpen}<p class="success" role="status">{label('copied')}</p>{/if}
	{#if domain}
		<div class="line detail">
			<div>
				<h3>{domain.name}</h3>
			<p>{domain.disconnected_at ? label('disconnected') : label('resumeHint')}</p>
			{#if !domain.inbound_provider && !domain.disconnected_at}<p>{label('legacyUnpinned')}</p>{/if}
			</div>
			<div class="actions">
				<button class="btn-ghost" type="button" disabled={busy} onclick={() => act(() => inspect(domain!.id))}><Icon name="refresh-line" size={15} /> {label('recheck')}</button>
				<button class="btn-ghost" type="button" disabled={busy} onclick={() => { selected = null; pendingChange = null; view = null; error = ''; }}>{label('backToDomains')}</button>
			</div>
		</div>
		{#if pendingChange}
			<p class="warning">{label('switchPreview', { direction: label(pendingChange.direction), from: providerName(displayProvider(domain, pendingChange.direction)), to: providerName(pendingChange.provider) })}</p>
			<button class="btn-ghost" type="button" disabled={busy} onclick={() => openDomain(domain!.id)}>{label('keepCurrent')}</button>
		{/if}
		{#if view}
			{#if !domain.disconnected_at}
				{@render directionsPanel(view, true, domain.receives_mail === false)}
				{#if view.authority}<p>{label('dnsHost', { host: view.authority.host || view.authority.servers.join(', '), name: view.authority.name })}</p>{/if}
				<p class="delivery"><Icon name="information-line" size={15} /> {label('delivery')}</p>
				<details>
					<summary>{label('deliveryTest')}</summary>
					<p>{label('deliveryManual')}</p>
				</details>
			{/if}
			{#if !pendingChange}
				<div class="manage">
					{#if !domain.disconnected_at}
						<label><small>{t('admin.catchall')}</small>
							<select disabled={busy} value={domain.catchall_user_id ?? ''} onchange={(event) => {
								const userId = event.currentTarget.value || null;
								void act(async () => { await request({ intent: 'catchall', domainId: domain!.id, userId }); await invalidateAll(); });
							}}>
								<option value="">{t('admin.nobodyHold')}</option>
								{#each users as user (user.id)}<option value={user.id}>{user.name} — {user.email}</option>{/each}
							</select>
						</label>
						<label><small>{label('receivesMail')}</small>
							<select disabled={busy} value={domain.receives_mail === false ? 'off' : 'on'} onchange={(event) => {
								const receivesMail = event.currentTarget.value === 'on';
								if (!receivesMail && !confirm(label('sendOnlyConfirm', { domain: domain!.name }))) {
									event.currentTarget.value = 'on';
									return;
								}
								void act(async () => { await request({ intent: 'receiving', domainId: domain!.id, receivesMail }); await invalidateAll(); });
							}}>
								<option value="on">{label('receivesMailOn')}</option>
								<option value="off">{label('sendOnly')}</option>
							</select>
						</label>
						{#each directions as direction}
							{@const active = displayProvider(domain, direction)}
							<label><small>{label(direction === 'inbound' ? 'changeReceiving' : 'changeSending')}</small>
								<select disabled={busy} value="" onchange={(event) => {
									const provider = event.currentTarget.value as EmailProviderKind | '';
									event.currentTarget.value = '';
									if (provider) void act(() => inspect(domain!.id, { direction, provider }));
								}}>
									<option value="">{providerName(active)}</option>
									{#each providers.filter((provider) => provider !== active) as provider}<option value={provider}>{providerName(provider)}</option>{/each}
								</select>
							</label>
						{/each}
					{/if}
					{#each view.operations.filter((op) => !op.direction && !op.provider) as op (op.action)}
						<button class="btn-ghost" type="button" disabled={busy} onclick={() => preview(domain!.id, op)}>{label(`operation.${op.action}`)}</button>
					{/each}
				</div>
			{/if}
			<div class="actions">
				{#each view.operations.filter((op) => !op.direction && op.provider) as op (op.action)}
					<button class="btn-primary" type="button" disabled={busy} onclick={() => preview(domain!.id, op)}>{label(`operation.${op.action}`)}</button>
				{/each}
			</div>
		{:else if busy}<p role="status">{label('checking')}</p>{/if}
	{:else if domains.length}
		<ul class="domains-list">
			{#each domains as item (item.id)}
				<li>
					<div class="line">
						<div class="min-w-0">
							<h3>{item.name}</h3>
							<p>{plural($page.data.locale, 'admin.addressCount', 'admin.addressCountPlural', addresses.filter((address) => address.domain_id === item.id).length)}</p>
						</div>
						<button class="btn-ghost" type="button" disabled={busy} onclick={() => openDomain(item.id)}>{item.disconnected_at ? label('manage') : label('resume')}</button>
					</div>
					{#if item.disconnected_at}<span class="pill">{label('disconnected')}</span>
					{:else}
						<div class="actions badges">
							{#each directions as direction}
								{#if direction === 'inbound' && item.receives_mail === false}
									<span class="pill">{label(direction)} · {label('sendOnly')}</span>
								{:else}
									<span class="pill">{label(direction)} · {direction === 'inbound' && !item.inbound_provider ? label('legacyRouting') : providerName(displayProvider(item, direction))} · {label((direction === 'inbound' ? item.receiving_enabled : item.sending_enabled) ? 'lastVerified' : 'notVerified')}</span>
								{/if}
							{/each}
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else}<p class="empty">{label('empty')}</p>{/if}
</section>

<dialog bind:this={dialog} class="surface-lg setup-dialog" aria-labelledby="domain-dialog-title" onclose={() => { dialogOpen = false; }} oncancel={(event) => { if (busy) event.preventDefault(); }}>
	<div class="line">
		<h2 id="domain-dialog-title">{label(stage === 'add' ? 'add' : stage === 'import' ? 'legacy' : stage === 'cutover' ? 'reviewCutover' : 'review')}</h2>
		<button class="btn-ghost close" type="button" aria-label={t('common.close')} disabled={busy} onclick={() => { error = ''; dialog.close(); }}><Icon name="close-line" size={19} /></button>
	</div>
	{#if stage === 'add'}
		<form onsubmit={saveDomain}>
			{#if discovered}
				<p>{label('discoveryComplete', { domain: discovered.selection.name })}</p>
				{@render directionsPanel(discovered.view, false, false)}
				{#if copied}<p class="success" role="status">{label('copied')}</p>{/if}
			{:else}
				<p>{label('addHint')}</p>
				<label><small>{label('hostname')}</small><input class="input" type="text" required maxlength="253" spellcheck="false" placeholder="example.com" bind:value={hostname} disabled={busy} /></label>
				<label><small>{label('primaryProvider')}</small>
					<select bind:value={inbound} disabled={busy} onchange={() => { if (!split) outbound = inbound; }}>
						{#each providers as provider}<option value={provider}>{providerName(provider)}</option>{/each}
					</select>
				</label>
				<label class="toggle"><input type="checkbox" bind:checked={split} disabled={busy} onchange={(event) => { outbound = event.currentTarget.checked ? providers.find((provider) => provider !== inbound)! : inbound; }} /> {label('split')}</label>
				{#if split}<label><small>{label('sendingProvider')}</small>
					<select bind:value={outbound} disabled={busy}>{#each providers as provider}<option value={provider}>{providerName(provider)}</option>{/each}</select>
				</label>{/if}
			{/if}
			<div class="actions footer">
				<button class="btn-ghost" type="button" disabled={busy} onclick={() => { if (discovered) { discovered = null; copied = ''; error = ''; } else dialog.close(); }}>{t(discovered ? 'common.back' : 'common.cancel')}</button>
				<button class="btn-primary" type="submit" disabled={busy}>{label(busy ? 'checking' : discovered ? 'saveSetup' : 'checkFirst')}</button>
			</div>
		</form>
	{:else if stage === 'review' && approval}
		{@const op = approval.operation}
		<p>{label(`operation.${op.action}`)} · <strong>{approval.name}</strong></p>
		<p class:warning={localOperation(op.action) || op.action === 'cf-enable'}>{label(`risk.${op.action}`)}</p>
		<div class="destinations">
			{#if op.previousProvider}<div><strong>{label('previousProvider')}</strong><span>{providerName(op.previousProvider)}</span></div>{/if}
			{#if op.provider}<div><strong>{label('primaryProvider')}</strong><span>{providerName(op.provider)}</span></div>{/if}
			{#if op.pinOutbound}<div><strong>{label('pinOutbound')}</strong><span>{providerName(op.pinOutbound)}</span></div>{/if}
			{#if op.account}<div><strong>{label('accountTarget')}</strong><span>{op.account}</span></div>{/if}
			{#if op.zone}<div><strong>{label('zone')}</strong><span>{op.zone}</span></div>{/if}
			{#if op.resource}<div><strong>{label('resource')}</strong><span>{op.resource}</span></div>{/if}
			{#if op.worker}<div><strong>Worker</strong><span>{op.worker}</span></div>{/if}
			{#if op.receiving?.host}<div><strong>{label('receivingHost')}</strong><span>{op.receiving.host}</span></div>{/if}
			{#if op.capabilities}<div><strong>{label('capabilities')}</strong>{#each Object.entries(op.capabilities) as [key, value]}<span>{label(key === 'sending' ? 'outbound' : 'inbound')}: {label(value)}</span>{/each}</div>{/if}
			{#if op.current.length}<div><strong>{label('current')}</strong>{#each op.current as target}<span>{target}</span>{/each}</div>{/if}
			{#if op.proposed.length}<div><strong>{label('proposed')}</strong>{#each op.proposed as target}<span>{target}</span>{/each}</div>{/if}
		</div>
		{#if op.records?.length}<ul class="approval-records" aria-label={label('dnsRecords')}>
			{#each op.records as record}<li><strong>{record.type}</strong> <code>{record.name} → {record.value}</code> · {label('priority')} {record.priority ?? '—'} · TTL {record.ttl ?? '—'}</li>{/each}
		</ul>{/if}
		<div class="actions footer">
			<button class="btn-ghost" type="button" disabled={busy} onclick={() => { error = ''; dialog.close(); }}>{label('leaveUnchanged')}</button>
			<button class="btn-primary" type="button" disabled={busy} onclick={approve}>{label(busy ? 'applying' : 'approve')}</button>
		</div>
	{:else if stage === 'import' && importPreview}
		<p>{label('importHint')}</p>
		<ul class="approval-records">
			{#each importPreview.rows as row}<li><strong>{row.name}</strong> · {providerName(row.inbound)} / {providerName(row.outbound)} · {label(row.conflict ? 'importAmbiguous' : 'importPreserve')}</li>{/each}
			{#each importPreview.discovery as row}<li><strong>{row.name}</strong> · {label(row.eligible ? 'importNew' : 'importIgnored')}</li>{/each}
		</ul>
		{#if !importPreview.rows.length && !importPreview.discovery.length}<p>{label('nothingToImport')}</p>{/if}
		<div class="actions footer">
			<button class="btn-ghost" type="button" disabled={busy} onclick={() => dialog.close()}>{t('common.cancel')}</button>
			<button class="btn-primary" type="button" disabled={busy || !(importPreview.rows.some((r) => !r.conflict) || importPreview.discovery.some((r) => r.eligible))} onclick={applyImport}>{label('import')}</button>
		</div>
	{:else if stage === 'cutover' && view}
		<p class="warning">{label('cutoverRisk')}</p>
		<div class="destinations">
			<div><strong>{label('current')}</strong>{#each view.inbound.current as target}<span>{target}</span>{/each}</div>
			<div><strong>{label('proposed')}</strong>{#each view.inbound.proposed as target}<span>{target}</span>{/each}</div>
		</div>
		<p>{label('cutoverManual')}</p>
		<div class="actions footer">
			<a href={view.inbound.url} target="_blank" rel="noopener noreferrer" class="btn-ghost">{label('openProvider')}</a>
			<button class="btn-primary" type="button" onclick={() => dialog.close()}>{label('keepCurrent')}</button>
		</div>
	{/if}
	{#if error}<p class="error" role="alert">{error}</p>{/if}
</dialog>

<style>
	.domains { margin-top: 1.25rem; padding: clamp(1rem, 3vw, 1.5rem); }
	h2, h3, h4 { font-weight: 600; overflow-wrap: anywhere; }
	h2 { display: flex; align-items: center; gap: .5rem; font-size: .9375rem; }
	h3 { font-size: .9rem; }
	h4 { margin-top: .85rem; font-size: .75rem; }
	p { color: var(--color-text-secondary); font-size: .8125rem; line-height: 1.55; margin-top: .35rem; }
	.line, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
	.line { justify-content: space-between; }
	.actions :is(a,button) { min-height: 2.15rem; font-size: .75rem; }
	.actions .action { color: var(--color-text); box-shadow: inset 0 0 0 1px var(--color-line); }
	.domains-list, .detail, .manage { margin-top: 1rem; }
	.domains-list li, .detail, .manage { padding: .875rem 0 .5rem; border-top: 1px solid var(--color-line); }
	.badges { margin-top: .5rem; }
	.pill { border-radius: 999px; background: var(--color-surface-muted); color: var(--color-text-secondary); font-size: .6875rem; padding: .175rem .55rem; }
	.pill.good, .success { color: var(--tone-good-fg); }
	.pill.good { background: var(--tone-good-bg); }
	.pill.warn, .warning { color: var(--tone-warn-fg); }
	.pill.warn { background: var(--tone-warn-bg); }
	.empty { margin-top: 1rem; }
	.steps { display: grid; gap: .75rem; margin: .75rem 0; }
	.step { min-width: 0; border: 1px solid var(--color-line); border-radius: .75rem; padding: .875rem; }
	.step.conflict { border-color: var(--tone-notice-line); }
	.step .actions { margin-top: .5rem; }
	.destinations { border-radius: .5rem; background: var(--color-surface-muted); padding: .65rem .75rem; margin: .65rem 0; font-size: .75rem; }
	.destinations > div { padding: .15rem 0; }
	.destinations strong { margin-right: .5rem; }
	.destinations span { display: block; overflow-wrap: anywhere; color: var(--color-text-secondary); }
	.records { margin-top: .25rem; }
	.records li { display: grid; grid-template-columns: 2.4rem minmax(0, 1fr) minmax(0, 1.5fr) auto auto auto; gap: .5rem; align-items: start; border-bottom: 1px solid var(--color-line); padding: .5rem 0; font-size: .75rem; }
	.records code, .approval-records code { overflow-wrap: anywhere; }
	.records small, label small { display: block; color: var(--color-muted); font-size: .6875rem; }
	.records button { font-size: .6875rem; padding: .2rem .45rem; }
	.delivery { display: flex; align-items: center; gap: .4rem; }
	details { margin-top: .5rem; font-size: .8rem; }
	summary { cursor: pointer; }
	.manage { display: flex; align-items: end; flex-wrap: wrap; gap: .5rem; }
	.manage label { flex: 1; min-width: 12rem; }
	.setup-dialog { width: min(36rem, calc(100% - 1.5rem)); max-height: calc(100dvh - 1.5rem); overflow-y: auto; overscroll-behavior: contain; margin: auto; padding: 1.25rem; color: var(--color-text); background: var(--color-surface); }
	.setup-dialog::backdrop { background: rgb(0 0 0 / .47); }
	.close { padding: .2rem; }
	label { display: block; min-width: 0; }
	form label { margin-top: .7rem; }
	select, .input { width: 100%; min-width: 0; margin-top: .25rem; padding: .5rem .65rem; border-radius: .5rem; font-size: .875rem; background: var(--color-surface-muted); color: var(--color-text); border: 1px solid var(--color-line); }
	.toggle { display: flex; gap: .5rem; align-items: center; font-size: .8125rem; }
	.toggle input { appearance: auto; }
	.footer { justify-content: flex-end; margin-top: .85rem; }
	.approval-records { margin: .5rem 0; font-size: .75rem; }
	.approval-records li { border-bottom: 1px solid var(--color-line); padding: .4rem 0; }
	.error { color: var(--color-danger); }
	@media (max-width: 42rem) {
		.records li { grid-template-columns: repeat(3, minmax(0, 1fr)); }
		.records li > span:nth-child(2), .records li > span:nth-child(3) { grid-column: 1 / -1; }
		.records li > strong { grid-column: 1 / -1; }
		.records button { justify-self: start; }
	}
</style>
