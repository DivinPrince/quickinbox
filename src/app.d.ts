import type { D1Database, ExecutionContext, R2Bucket } from '@cloudflare/workers-types';
import type { WorkersAiBinding } from '$lib/server/ai-provider';
import type { ApiScope, AuthMethod } from '$lib/server/api-access';
import type { CloudflareSendEmailBinding } from '$lib/server/providers/cloudflare-provider';
import type { Domain, LinkedAccount, MailAddress, User } from '$lib/types';

declare global {
	namespace App {
		interface Platform {
			ctx: ExecutionContext;
			env: {
				DB: D1Database;
				ATTACHMENTS: R2Bucket;
				ASSETS: Fetcher;
				EMAIL: CloudflareSendEmailBinding;
				/** `nightmail` (default), `cloudflare` or `resend`. */
				EMAIL_PROVIDER?: string;
				/** Nightmail API key — `wrangler secret put NIGHTMAIL_API_KEY`. */
				NIGHTMAIL_API_KEY?: string;
				/** Signing secret from the Nightmail inbound webhook (whsec_…). */
				NIGHTMAIL_WEBHOOK_SECRET?: string;
				NIGHTMAIL_SETUP_API_KEY?: string;
				/** Comma-separated domains when EMAIL_PROVIDER=cloudflare. */
				CLOUDFLARE_MAIL_DOMAINS?: string;
				/** Resend API key — `wrangler secret put RESEND_API_KEY`. */
				RESEND_API_KEY: string;
				RESEND_RECEIVING_API_KEY?: string;
				RESEND_FORWARDING_HOST?: string;
				RESEND_SETUP_API_KEY?: string;
				RESEND_SETUP_ACCOUNT_KEY_ID?: string;
				CLOUDFLARE_SETUP_API_TOKEN?: string;
				CLOUDFLARE_SETUP_POLICY_TOKEN?: string;
				CLOUDFLARE_SETUP_ACCOUNT_ID?: string;
				CLOUDFLARE_SETUP_WORKER?: string;
				CF_VERSION_METADATA?: { id: string };
				/** Signing secret from the Resend webhook (whsec_…). */
				RESEND_WEBHOOK_SECRET: string;
				/** Web Push application server public key. */
				VAPID_PUBLIC_KEY?: string;
				/** Web Push application server private key. */
				VAPID_PRIVATE_KEY?: string;
				/** A mailto: or https: contact URI for Web Push. */
				VAPID_SUBJECT?: string;
				/** Bot token from @BotFather — enables Telegram notifications. */
				TELEGRAM_BOT_TOKEN?: string;
				/** Chat, group, or channel the notifications go to. */
				TELEGRAM_CHAT_ID?: string;
				/** Topic id when the chat is a forum supergroup. */
				TELEGRAM_THREAD_ID?: string;
				/** Public URL of this install, linked from notifications. */
				APP_URL?: string;
				/** Optional TypeSafe key for inbound category/spam classification. */
				TYPESAFE_API_KEY?: string;
				/** `false` stops all sending with API keys and MCP tokens. */
				API_SEND_ENABLED?: string;
				/** Sends per user per UTC day for API keys and MCP tokens (default 100, 0 = no limit). */
				API_DAILY_SEND_LIMIT?: string;
				/** Workers AI, for an admin who picks it as the instance drafting provider. */
				AI?: WorkersAiBinding;
				/** 32+ random characters; encrypts the AI provider keys people save. */
				ENCRYPTION_KEY?: string;
			};
		}
		interface Locals {
			user: User | null;
			/** How this request authenticated — sessions are unrestricted. */
			authMethod: AuthMethod | null;
			/** Scopes on the bearer token; empty for a browser session. */
			apiScopes: ApiScope[];
			apiTokenId: string | null;
			/** Connected domains, loaded once per request for the switcher. */
			domains: Domain[];
			/** The signed-in user's sending identities. */
			addresses: MailAddress[];
			/** Active domain filter, or null for the combined inbox. */
			activeDomainId: string | null;
			/** Server-only id of the session credential used for this request. */
			currentSessionId: string | null;
			/** Every account signed in on this browser (active first). Page requests only. */
			accounts: LinkedAccount[];
			/** Active UI theme id (Zero, Classic, or a drop-in folder). */
			uiTheme: string;
			/** Active UI locale (en, fr, zh-CN, es). */
			locale: string;
		}
	}
}

export {};
