import type { AvailableDomain, MailAddress } from '$lib/types';
import {
	isProviderKind,
	parseMailDomains,
	ProviderError,
	toAvailableDomain,
	type EmailProvider,
	type EmailProviderKind
} from './email-provider';
import { ConfigError } from './errors';
import { ReplyGuardError } from './outbox';
import { SendAttemptError } from './send-attempts';
import { SendPolicyError } from './send-policy';
import { createCloudflareProvider } from './providers/cloudflare-provider';
import { createResendProvider, getResendReceivingClient } from './providers/resend-provider';
import { createNightmailProvider } from './providers/nightmail-provider';
import type { ResendClient } from './resend';
import { getDomain, legacyOutboundProvider, type ManagedDomain } from './domains';
import { domainOf } from './email-address';

export { ConfigError } from './errors';
export { ProviderError } from './email-provider';

type PlatformLike = App.Platform | undefined | null;

/** EMAIL_PROVIDER as set, or null when unset. */
export function configuredProviderKind(platform: PlatformLike): EmailProviderKind | null {
	const raw = platform?.env.EMAIL_PROVIDER?.trim().toLowerCase();
	if (!raw) return null;
	if (isProviderKind(raw)) return raw;
	throw new ConfigError(`Unknown EMAIL_PROVIDER "${platform?.env.EMAIL_PROVIDER}". Use "nightmail", "cloudflare" or "resend".`);
}

/** The provider new domains and first-run setup start with. */
export function getEmailProviderKind(platform: PlatformLike): EmailProviderKind {
	return configuredProviderKind(platform) ?? 'nightmail';
}

export function safeEmailProviderKind(platform: PlatformLike): EmailProviderKind {
	try {
		return getEmailProviderKind(platform);
	} catch {
		return 'nightmail';
	}
}

/** Where an unpinned legacy domain sends; Nightmail never adopts one implicitly. */
export function legacyOutboundFor(platform: PlatformLike, domain: Pick<ManagedDomain, 'id' | 'name'>): EmailProviderKind {
	return legacyOutboundProvider(configuredProviderKind(platform), domain);
}

export function getEmailProvider(platform: PlatformLike, kind = getEmailProviderKind(platform)): EmailProvider {
	switch (kind) {
		case 'resend': {
			const apiKey = platform?.env.RESEND_API_KEY;
			if (!apiKey) {
				throw new ConfigError(
					'RESEND_API_KEY is not set. Add it with `wrangler secret put RESEND_API_KEY` (or to .dev.vars locally).'
				);
			}
			return createResendProvider(apiKey);
		}
		case 'cloudflare': {
			const email = platform?.env.EMAIL;
			if (!email) {
				throw new ConfigError(
					'Cloudflare Email binding EMAIL is missing. Add a send_email binding named EMAIL in wrangler.jsonc.'
				);
			}
			return createCloudflareProvider(email, platform?.env.CLOUDFLARE_MAIL_DOMAINS ?? '');
		}
		case 'nightmail': {
			const apiKey = platform?.env.NIGHTMAIL_API_KEY;
			if (!apiKey) {
				throw new ConfigError(
					'NIGHTMAIL_API_KEY is not set. Add it with `wrangler secret put NIGHTMAIL_API_KEY` (or to .dev.vars locally).'
				);
			}
			return createNightmailProvider(apiKey);
		}
		default: {
			const _never: never = kind;
			return _never;
		}
	}
}

export function outboundProviderFor(platform: PlatformLike) {
	return async (from: MailAddress): Promise<EmailProvider> => {
		const db = platform?.env.DB;
		const domain = db && await getDomain(db, from.domain_id);
		if (!domain || domain.disconnected_at || domain.name !== domainOf(from.address)) {
			throw new ProviderError(409, 'invalid_sender_domain', 'The sending domain is not connected');
		}
		if (domain.outbound_provider && !domain.outbound_active) {
			throw new ProviderError(409, 'sender_setup_pending', 'Finish sending setup in Admin → Domains');
		}
		return getEmailProvider(platform, domain.outbound_provider ?? legacyOutboundFor(platform, domain));
	};
}

export function hasProviderConfigured(platform: PlatformLike): boolean {
	try {
		const kind = getEmailProviderKind(platform);
		switch (kind) {
			case 'resend':
				return Boolean(platform?.env.RESEND_API_KEY);
			case 'cloudflare':
				return Boolean(platform?.env.EMAIL) && parseMailDomains(platform?.env.CLOUDFLARE_MAIL_DOMAINS).length > 0;
			case 'nightmail':
				return Boolean(platform?.env.NIGHTMAIL_API_KEY);
			default: {
				const _never: never = kind;
				return _never;
			}
		}
	} catch {
		return false;
	}
}

export async function listAvailableDomains(
	platform: PlatformLike,
	connectedIds: Iterable<string> = []
): Promise<AvailableDomain[]> {
	const connected = new Set(connectedIds);
	const remote = await getEmailProvider(platform).listDomains();
	return remote.map((domain) => toAvailableDomain(domain, connected.has(domain.id)));
}

/** Resend receiving API — used only by the Resend webhook handler. */
export function getResendClient(platform: PlatformLike): ResendClient {
	const apiKey = platform?.env.RESEND_RECEIVING_API_KEY || platform?.env.RESEND_API_KEY;
	if (!apiKey) {
		throw new ConfigError(
			'RESEND_API_KEY is not set. Add it with `wrangler secret put RESEND_API_KEY` (or to .dev.vars locally).'
		);
	}
	return getResendReceivingClient(apiKey);
}

export function getWebhookSecret(platform: PlatformLike): string | null {
	return platform?.env.RESEND_WEBHOOK_SECRET ?? null;
}

export function providerLoadError(kind: EmailProviderKind, error: unknown): string {
	if (error instanceof ConfigError || error instanceof ProviderError) return error.message;
	switch (kind) {
		case 'resend':
			return 'Could not reach Resend. Check the API key and try again.';
		case 'cloudflare':
			return 'Could not load Cloudflare Email domains. Check EMAIL_PROVIDER and CLOUDFLARE_MAIL_DOMAINS.';
		case 'nightmail':
			return 'Could not reach Nightmail. Check NIGHTMAIL_API_KEY and try again.';
		default: {
			const _never: never = kind;
			return _never;
		}
	}
}

export function describeProviderError(error: unknown, fallback = 'Failed to send email'): string {
	if (error instanceof ConfigError || error instanceof ProviderError) return error.message;
	return error instanceof Error ? error.message : fallback;
}

/**
 * Why a send was refused, for clients that branch on it: `send_in_progress`
 * means retry the same key later, `send_outcome_unknown` or `already_sent`
 * mean don't. The same codes MCP returns.
 */
export function codeForSendError(error: unknown): string | undefined {
	if (
		error instanceof SendAttemptError ||
		error instanceof SendPolicyError ||
		error instanceof ReplyGuardError
	) {
		return error.code;
	}
	return undefined;
}

export function statusForProviderError(error: unknown): number {
	if (error instanceof ConfigError) return 503;
	if (
		error instanceof SendAttemptError ||
		error instanceof SendPolicyError ||
		error instanceof ReplyGuardError
	) {
		return error.status;
	}
	if (error instanceof ProviderError) return error.status >= 500 ? 502 : 400;
	return 400;
}
