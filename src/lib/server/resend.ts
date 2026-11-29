/**
 * Minimal typed client for the Resend REST API.
 *
 * Covers everything this app needs: sending, domain discovery (used by
 * onboarding) and the inbound "receiving" endpoints. Written against fetch so
 * it runs on Workers without pulling in the Node SDK.
 *
 * Docs: https://resend.com/docs/api-reference
 */

const API_BASE = 'https://api.resend.com';

export class ResendError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'ResendError';
		this.status = status;
		this.code = code;
	}
}

export type ResendDomainStatus =
	| 'not_started'
	| 'pending'
	| 'verified'
	| 'failed'
	| 'temporary_failure';

export type ResendDomainRecord = {
	record: string;
	name: string;
	type: string;
	value: string;
	ttl?: string | number;
	status?: string;
	priority?: number;
};

export type ResendDomain = {
	id: string;
	name: string;
	status: ResendDomainStatus;
	created_at: string;
	region: string;
	capabilities?: {
		sending?: 'enabled' | 'disabled';
		receiving?: 'enabled' | 'disabled';
	};
	records?: ResendDomainRecord[];
};

export type SendEmailPayload = {
	from: string;
	to: string | string[];
	subject: string;
	cc?: string | string[];
	bcc?: string | string[];
	reply_to?: string | string[];
	html?: string;
	text?: string;
	headers?: Record<string, string>;
	attachments?: Array<{
		filename: string;
		content?: string;
		path?: string;
		content_type?: string;
		content_id?: string;
	}>;
	tags?: Array<{ name: string; value: string }>;
	scheduled_at?: string;
};

export type ReceivedAttachment = {
	id: string;
	filename: string;
	content_type: string;
	content_disposition?: string;
	content_id?: string;
	size?: number;
	download_url?: string;
	expires_at?: string;
};

export type ReceivedEmail = {
	object: 'email';
	id: string;
	from: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	reply_to?: string[];
	subject: string | null;
	html: string | null;
	text: string | null;
	headers?: Record<string, string>;
	created_at: string;
	message_id?: string | null;
	received_for?: string[];
	attachments?: ReceivedAttachment[];
};

type ListResponse<T> = { object: 'list'; has_more: boolean; data: T[] };

export type ResendClient = ReturnType<typeof createResendClient>;

export function createResendClient(apiKey: string) {
	if (!apiKey) {
		throw new ResendError(500, 'missing_api_key', 'RESEND_API_KEY is not configured');
	}

	async function request<T>(
		path: string,
		init: RequestInit & { idempotencyKey?: string; deadline?: boolean } = {}
	): Promise<T> {
		const { idempotencyKey, deadline = true, ...rest } = init;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
			...(rest.body ? { 'Content-Type': 'application/json' } : {}),
			...((rest.headers as Record<string, string>) ?? {})
		};

		if (idempotencyKey) {
			headers['Idempotency-Key'] = idempotencyKey;
		}

		const response = await fetch(`${API_BASE}${path}`, {
			...rest, headers, redirect: 'manual', ...(deadline ? { signal: AbortSignal.timeout(10_000) } : {})
		});
		const raw = await response.text();
		const parsed = raw ? safeJsonParse(raw) : null;

		if (!response.ok) {
			const error = (parsed ?? {}) as { name?: string; message?: string; error?: string };
			throw new ResendError(
				response.status,
				error.name ?? 'resend_error',
				error.message ?? error.error ?? `Resend request failed (${response.status})`
			);
		}

		return parsed as T;
	}

	async function list<T extends { id: string }>(path: string): Promise<T[]> {
		const items: T[] = [];
		const seen = new Set<string>();
		let after: string | undefined;
		for (let page = 0; page < 20; page++) {
			const query = new URLSearchParams({ limit: '100', ...(after ? { after } : {}) });
			const result = await request<ListResponse<T>>(`${path}?${query}`);
			if (!Array.isArray(result?.data) || typeof result.has_more !== 'boolean') break;
			for (const item of result.data) {
				if (!item?.id || seen.has(item.id)) throw new ResendError(502, 'repeated_cursor', 'Resend returned overlapping list pages');
				seen.add(item.id);
				items.push(item);
			}
			if (!result.has_more) return items;
			after = result.data.at(-1)?.id;
			if (!after) break;
		}
		throw new ResendError(502, 'incomplete_list', 'Resend returned an incomplete list');
	}

	return {
		/** POST /emails — https://resend.com/docs/api-reference/emails/send-email */
		async send(payload: SendEmailPayload, idempotencyKey?: string): Promise<{ id: string }> {
			return request<{ id: string }>('/emails', {
				method: 'POST',
				body: JSON.stringify(payload),
				idempotencyKey,
				deadline: false
			});
		},

		/** GET /domains — used by onboarding to show what this key can reach. */
		async listDomains(): Promise<ResendDomain[]> {
			return list<ResendDomain>('/domains');
		},

		/** GET /domains/:id — includes the DNS `records` array (SPF/DKIM/MX). */
		async getDomain(id: string): Promise<ResendDomain> {
			return request<ResendDomain>(`/domains/${encodeURIComponent(id)}`);
		},

		async createDomain(name: string, capabilities: NonNullable<ResendDomain['capabilities']>) {
			return request<ResendDomain>('/domains', { method: 'POST', body: JSON.stringify({ name, capabilities }) });
		},

		async enableDomainCapabilities(id: string, capabilities: NonNullable<ResendDomain['capabilities']>) {
			return request<{ id: string }>(`/domains/${encodeURIComponent(id)}`, {
				method: 'PATCH', body: JSON.stringify({ capabilities })
			});
		},

		async verifyDomain(id: string) {
			return request<{ id: string }>(`/domains/${encodeURIComponent(id)}/verify`, { method: 'POST' });
		},

		async listWebhooks() {
			return list<{ id: string; endpoint: string; status: string; events: string[] }>('/webhooks');
		},

		async listApiKeys() {
			return list<{ id: string; name: string }>('/api-keys');
		},

		/** GET /emails/receiving/:id — full inbound message (webhooks carry metadata only). */
		async getReceivedEmail(
			id: string,
			htmlFormat: 'data_uri' | 'cid' = 'data_uri'
		): Promise<ReceivedEmail> {
			return request<ReceivedEmail>(`/emails/receiving/${encodeURIComponent(id)}?html_format=${htmlFormat}`);
		},

		/** GET /emails/receiving/:id/attachments — metadata plus signed download_url. */
		async listReceivedAttachments(id: string): Promise<ReceivedAttachment[]> {
			const result = await request<ListResponse<ReceivedAttachment>>(
				`/emails/receiving/${encodeURIComponent(id)}/attachments`
			);
			if (!Array.isArray(result?.data)) throw new ResendError(502, 'incomplete_attachments', 'Resend did not return the attachment inventory');
			return result.data;
		},

		/** Signed URLs are pre-authenticated — no bearer token here. */
		async downloadAttachment(url: string): Promise<Uint8Array> {
			const response = await fetch(url);
			if (!response.ok) {
				throw new ResendError(
					response.status,
					'attachment_download_failed',
					`Failed to download attachment (${response.status})`
				);
			}
			return new Uint8Array(await response.arrayBuffer());
		}
	};
}

function safeJsonParse(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return null;
	}
}

/** Resend requires a verified domain before it will accept a send. */
export function isDomainSendable(domain: ResendDomain): boolean {
	return domain.status === 'verified' && domain.capabilities?.sending !== 'disabled';
}

export function isDomainReceivable(domain: ResendDomain): boolean {
	return domain.capabilities?.receiving === 'enabled';
}
