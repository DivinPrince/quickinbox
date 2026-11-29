<script lang="ts">
	import Icon from '$lib/components/Icon.svelte';
	import WizardShell from '$lib/components/WizardShell.svelte';
	import AddressField from '$lib/components/AddressField.svelte';
	import { APP_NAME } from '$lib/constants';
	import { t } from '$lib/i18n';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	let creating = $state(false);
	let error = $state('');

	let localPart = $state('');
	let addressDomainId = $state('');

	// Seed the picker with the first connected domain once data is available.
	$effect(() => {
		if (!addressDomainId && data.domains[0]) {
			addressDomainId = data.domains[0].id;
		}
	});

	// Step 1 only appears for an admin who hasn't connected anything yet.
	const needsDomain = $derived(data.domains.length === 0);
	const cleanLocal = $derived(localPart.trim().toLowerCase().replace(/@.*$/, ''));
	const activeDomain = $derived(data.domains.find((domain) => domain.id === addressDomainId));

	async function claimAddress(event: SubmitEvent) {
		event.preventDefault();
		creating = true;
		error = '';

		try {
			const res = await fetch('/api/addresses', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ domainId: addressDomainId, localPart: cleanLocal })
			});
			const body = await res.json();
			if (!res.ok) {
				error = body.error ?? t('onboarding.couldNotCreateAddress');
				return;
			}
			window.location.href = '/inbox';
		} catch {
			error = t('common.networkError');
		} finally {
			creating = false;
		}
	}
</script>

<svelte:head>
	<title>{t('setup.title', { app: APP_NAME })}</title>
</svelte:head>

<WizardShell
	title={needsDomain ? t('onboarding.connectDomain') : t('onboarding.claimAddress')}
	subtitle={needsDomain ? t('domainSetup.bootstrapHint') : t('onboarding.chooseAddress')}
>
	{#if needsDomain}
		{#if !data.isAdmin}
			<div class="surface-lg notice">
				<Icon name="time-line" size={18} />
				<div>
					<p class="notice-title">{t('onboarding.waitingAdminTitle')}</p>
					<p class="notice-body">{t('onboarding.waitingAdminBody')}</p>
				</div>
			</div>
		{:else}
			<a href="/admin" class="btn-primary w-full py-2.5">{t('domainSetup.openAdmin')}</a>
		{/if}
	{:else}
		<form class="surface-lg address-card" onsubmit={claimAddress}>
			<AddressField bind:localPart bind:domainId={addressDomainId} domains={data.domains} />

			{#if cleanLocal && activeDomain}
				<p class="preview">
					{t('onboarding.sendReceiveAs', { address: `${cleanLocal}@${activeDomain.name}` })}
				</p>
			{/if}

			{#if activeDomain && !activeDomain.receiving_enabled}
				<p class="hint">
					<Icon name="information-line" size={14} />
					{t('onboarding.receivingOff', { domain: activeDomain.name })}
				</p>
			{/if}

			{#if error}<p class="error">{error}</p>{/if}

			<button
				type="submit"
				class="btn-primary w-full py-2.5 mt-4"
				disabled={creating || !cleanLocal}
			>
				{creating ? t('common.creating') : t('onboarding.goToInbox')}
			</button>
		</form>

		{#if data.isAdmin}
			<p class="footnote">
				{t('onboarding.moreDomainsFootnote')} <a href="/admin">{t('nav.admin')}</a>.
			</p>
		{/if}
	{/if}
</WizardShell>

<style>
	.address-card {
		padding: 1.5rem;
	}

	.preview {
		margin-top: 0.75rem;
		font-size: 0.8125rem;
		color: var(--color-text-secondary);
	}

	.notice {
		display: flex;
		gap: 0.75rem;
		padding: 1.25rem;
		color: var(--color-text-secondary);
	}

	.notice-title {
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--color-text);
	}

	.notice-body {
		margin-top: 0.25rem;
		font-size: 0.8125rem;
		line-height: 1.5;
	}

	.hint {
		display: flex;
		align-items: flex-start;
		gap: 0.375rem;
		margin-top: 0.875rem;
		font-size: 0.75rem;
		line-height: 1.5;
		color: var(--color-muted);
	}

	.error {
		margin-top: 0.75rem;
		font-size: 0.8125rem;
		color: var(--color-danger);
	}

	.footnote {
		margin-top: 1rem;
		text-align: center;
		font-size: 0.75rem;
		color: var(--color-muted);
	}

	.footnote a {
		color: var(--color-text-secondary);
		text-decoration: underline;
	}
</style>
