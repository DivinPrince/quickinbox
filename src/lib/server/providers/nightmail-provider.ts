import type { OutboundAttachmentInput } from '$lib/types';
import { createNightmailClient, NightmailError, type NightmailDomain } from '../nightmail';
import type { EmailProvider, ProviderDomain } from '../email-provider';
import { ProviderError } from '../email-provider';
import type { OutboundMailInput, OutboundMailResult } from '../send-mail';

export function createNightmailProvider(apiKey: string): EmailProvider {
	const client = createNightmailClient(apiKey);

	return {
		kind: 'nightmail',
		async send(input: OutboundMailInput): Promise<OutboundMailResult> {
			const attachments: string[] = [];
			for (const [index, file] of (input.attachments ?? []).entries()) {
				try {
					const uploaded = await client.uploadAttachment(toUpload(file), input.idempotencyKey ? `${input.idempotencyKey}:${index}` : undefined);
					if (!uploaded?.id) throw new NightmailError(502, 'missing_attachment_id', 'Nightmail did not return an attachment id');
					attachments.push(uploaded.id);
				} catch (error) {
					const status = error instanceof NightmailError && error.status < 500 ? error.status : 502;
					throw new ProviderError(status, 'attachment_upload_failed', error instanceof Error ? error.message : 'Attachment upload failed');
				}
			}
			try {
				const result = await client.send({
					from: input.from.address,
					...(input.senderName?.trim() ? { fromName: input.senderName.trim() } : {}),
					to: list(input.to),
					...(input.cc?.length ? { cc: list(input.cc) } : {}),
					...(input.bcc?.length ? { bcc: list(input.bcc) } : {}),
					replyTo: [input.replyToAddress ?? input.from.address],
					subject: input.subject,
					text: input.text,
					...(input.html ? { html: input.html } : {}),
					...(input.headers && Object.keys(input.headers).length
						? { headers: Object.entries(input.headers).map(([name, value]) => ({ name, value })) }
						: {}),
					...(attachments.length ? { attachments } : {})
				}, input.idempotencyKey);
				if (!result?.id) throw new ProviderError(502, 'missing_message_id', 'Nightmail did not return a message id');
				return { providerId: result.id };
			} catch (error) {
				throw wrapNightmailError(error);
			}
		},
		async listDomains(): Promise<ProviderDomain[]> {
			try {
				return (await client.listDomains()).map(toProviderDomain);
			} catch (error) {
				throw wrapNightmailError(error);
			}
		},
		async getDomain(id: string): Promise<ProviderDomain> {
			try {
				return toProviderDomain(await client.getDomain(id));
			} catch (error) {
				throw wrapNightmailError(error);
			}
		}
	};
}

function list(value: string | string[]): string[] {
	return Array.isArray(value) ? value : [value];
}

function toUpload(file: OutboundAttachmentInput) {
	const inline = file.disposition !== 'attachment' && !!file.contentId;
	return {
		filename: file.filename,
		contentType: file.type,
		disposition: inline ? 'inline' as const : 'attachment' as const,
		...(inline ? { contentId: file.contentId } : {}),
		content: file.content
	};
}

function toProviderDomain(domain: NightmailDomain): ProviderDomain {
	return {
		id: domain.id,
		name: domain.name,
		status: domain.sending === 'verified' ? 'verified' : 'pending',
		region: domain.region ?? null,
		sendingEnabled: domain.sending === 'verified',
		receivingEnabled: domain.receiving === 'verified'
	};
}

function wrapNightmailError(error: unknown): ProviderError {
	if (error instanceof ProviderError) return error;
	if (error instanceof NightmailError) {
		if (error.status === 503 && error.code === 'CONTENT_SCREEN_UNAVAILABLE') return new ProviderError(503, 'nightmail_screen_unavailable', error.message);
		return error.code === 'IDEMPOTENCY_IN_PROGRESS'
			? new ProviderError(503, error.code, 'Nightmail is still processing this send')
			: new ProviderError(error.status, error.code, error.message);
	}
	return new ProviderError(502, 'nightmail_error', error instanceof Error ? error.message : 'Nightmail request failed');
}
