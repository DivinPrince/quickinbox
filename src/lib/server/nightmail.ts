/**
 * Minimal typed client for the Nightmail REST API, written against fetch so it
 * runs on Workers without the SDK.
 *
 * Docs: https://nightmail.dev/docs
 */

const API_BASE = 'https://nightmail.dev';

export class NightmailError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = 'NightmailError';
		this.status = status;
		this.code = code;
	}
}

export type NightmailDnsRecord = {
	name: string;
	type: 'CNAME' | 'TXT' | 'MX';
	value: string;
	priority?: number;
	purpose: 'sending' | 'receiving' | 'mail_from' | 'dmarc' | 'links';
	status: 'pending' | 'verified';
};

export type NightmailDomain = {
	id: string;
	name: string;
	region: string;
	verified: boolean;
	ready: boolean;
	sending: 'pending' | 'verified';
	receiving: 'pending' | 'verified';
	dns: NightmailDnsRecord[];
	builtIn?: boolean;
};

export type NightmailInboundDomain = {
	id: string;
	name: string;
	status: 'off' | 'provisioning' | 'waiting_for_mx' | 'active' | 'disabling' | 'disabled' | 'failed';
	catchAll: 'create_address' | 'store';
	dns: { type: 'MX'; name: string; value: string; priority: number }[];
	mx: { state: string } | null;
};

export type NightmailInboundWebhook = {
	id: string;
	name: string | null;
	url: string;
	eventTypes: string[];
	paused: boolean;
	addressIds: string[] | null;
	format: string;
};

type Mailbox = { name: string | null; address: string };

export type NightmailInboundMessage = {
	id: string;
	from: Mailbox;
	to: Mailbox[];
	cc: Mailbox[];
	subject: string;
	text: string;
	html?: string | null;
	messageId: string | null;
	inReplyTo: string | null;
	references: string[];
	addresses?: { id: string; address: string }[];
	envelopeTo?: string[];
	attachments?: { id: string; filename: string; contentType: string; size: number; disposition: string; contentId: string | null }[];
};

export type NightmailSendPayload = {
	from: string;
	fromName?: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	replyTo?: string[];
	subject: string;
	text?: string;
	html?: string;
	headers?: { name: string; value: string }[];
	attachments?: string[];
};

export type NightmailAttachmentUpload = {
	filename: string;
	contentType: string;
	disposition: 'attachment' | 'inline';
	contentId?: string;
	content: string;
};

type Page<T> = { data: T[]; nextCursor: string | null };

export type NightmailClient = ReturnType<typeof createNightmailClient>;

export function createNightmailClient(apiKey: string) {
	if (!apiKey) {
		throw new NightmailError(500, 'missing_api_key', 'NIGHTMAIL_API_KEY is not configured');
	}

	async function request<T>(
		path: string,
		init: RequestInit & { idempotencyKey?: string; deadline?: boolean } = {}
	): Promise<T> {
		const { idempotencyKey, deadline = true, ...rest } = init;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${apiKey}`,
			...(rest.body ? { 'Content-Type': 'application/json' } : {}),
			...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
		};
		const response = await fetch(`${API_BASE}${path}`, {
			...rest, headers, redirect: 'manual', ...(deadline ? { signal: AbortSignal.timeout(10_000) } : {})
		});
		const raw = await response.text();
		const parsed = raw ? safeJsonParse(raw) : null;
		if (!response.ok) {
			const error = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
			throw new NightmailError(
				response.status,
				error?.code ?? 'nightmail_error',
				error?.message ?? `Nightmail request failed (${response.status})`
			);
		}
		return parsed as T;
	}

	async function list<T extends { id: string }>(path: string, params: Record<string, string>): Promise<T[]> {
		const items: T[] = [];
		const seen = new Set<string>();
		let cursor: string | null = null;
		for (let page = 0; page < 50; page++) {
			const query = new URLSearchParams({ ...params, ...(cursor ? { cursor } : {}) });
			const result: Page<T> = await request<Page<T>>(`${path}?${query}`);
			if (!Array.isArray(result?.data)) break;
			for (const item of result.data) {
				if (!item?.id || seen.has(item.id)) throw new NightmailError(502, 'repeated_cursor', 'Nightmail returned overlapping list pages');
				seen.add(item.id);
				items.push(item);
			}
			if (!result.nextCursor) return items;
			cursor = result.nextCursor;
		}
		throw new NightmailError(502, 'incomplete_list', 'Nightmail returned an incomplete list');
	}

	const id = (value: string) => encodeURIComponent(value);

	return {
		async send(payload: NightmailSendPayload, idempotencyKey?: string): Promise<{ id: string }> {
			return request<{ id: string }>('/v1/emails/send', {
				method: 'POST', body: JSON.stringify(payload), idempotencyKey, deadline: false
			});
		},

		async uploadAttachment(upload: NightmailAttachmentUpload, idempotencyKey?: string): Promise<{ id: string }> {
			return request<{ id: string }>('/v1/attachments', { method: 'POST', body: JSON.stringify(upload), idempotencyKey });
		},

		async listDomains(): Promise<NightmailDomain[]> {
			return (await list<NightmailDomain>('/v1/domains', { limit: '10', refresh: 'false' })).filter((domain) => !domain.builtIn);
		},

		async getDomain(domainId: string): Promise<NightmailDomain> {
			return request<NightmailDomain>(`/v1/domains/${id(domainId)}`);
		},

		async createDomain(name: string) {
			return request<Partial<NightmailDomain> & { operationId?: string }>('/v1/domains', { method: 'POST', body: JSON.stringify({ name }) });
		},

		async verifyDomain(domainId: string) {
			return request<NightmailDomain>(`/v1/domains/${id(domainId)}/verify`, { method: 'POST' });
		},

		async chooseReceivingHost(domainId: string, host: string) {
			return request<NightmailDomain>(`/v1/domains/${id(domainId)}/receiving-host`, { method: 'POST', body: JSON.stringify({ host }) });
		},

		async getInboundDomain(domainId: string): Promise<NightmailInboundDomain | null> {
			try {
				return await request<NightmailInboundDomain>(`/v1/inbound/domains/${id(domainId)}`);
			} catch (error) {
				if (error instanceof NightmailError && error.status === 404) return null;
				throw error;
			}
		},

		async enableInboundDomain(domainId: string) {
			return request<NightmailInboundDomain>(`/v1/inbound/domains/${id(domainId)}/enable`, {
				method: 'POST', body: JSON.stringify({ catchAll: 'create_address' })
			});
		},

		async listInboundWebhooks(): Promise<NightmailInboundWebhook[]> {
			return list<NightmailInboundWebhook>('/v1/inbound/webhooks', { limit: '100' });
		},

		async me() {
			return request<{ workspaceId: string; permissions: string[]; domains: string[] }>('/v1/me');
		},

		async getInboundMessage(messageId: string): Promise<NightmailInboundMessage> {
			return request<NightmailInboundMessage>(`/v1/inbound/messages/${id(messageId)}?includeHtml=true`);
		},

		async getInboundAddress(addressId: string) {
			return request<{ id: string; address: string }>(`/v1/inbound/addresses/${id(addressId)}`);
		},

		/** The download URL is presigned, so the bytes are fetched without the bearer token. */
		async downloadAttachment(messageId: string, attachmentId: string): Promise<Uint8Array> {
			const { url } = await request<{ url: string }>(`/v1/inbound/messages/${id(messageId)}/attachments/${id(attachmentId)}`);
			const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
			if (!response.ok) {
				throw new NightmailError(response.status, 'attachment_download_failed', `Failed to download attachment (${response.status})`);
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
