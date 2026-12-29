/**
 * OpenAI-compatible routers Settings can fill in by name. Each publishes its
 * model list without a key, so the browser reads it directly and the model
 * field can offer every model instead of a hand-kept few.
 */
export type AiServer = {
	name: string;
	baseUrl: string;
	modelsUrl: string;
	/** Sent with each request to this server only. */
	headers?: Record<string, string>;
};

export const AI_SERVERS: readonly AiServer[] = [
	{
		name: 'OpenRouter',
		baseUrl: 'https://openrouter.ai/api/v1',
		modelsUrl: 'https://openrouter.ai/api/v1/models'
	},
	{
		name: 'TrustedRouter',
		baseUrl: 'https://api.trustedrouter.com/v1',
		// The full list also has image, audio, video and embedding models.
		modelsUrl: 'https://api.trustedrouter.com/v1/models?output_modalities=text',
		headers: { 'X-Title': 'Quickinbox' }
	}
];

const LIST_TIMEOUT_MS = 30_000;

/** The known server a base URL points at, whether or not it ends in /chat/completions. */
export function aiServerFor(baseUrl: string | null): AiServer | null {
	const root = (baseUrl ?? '')
		.trim()
		.replace(/\/+$/, '')
		.replace(/\/chat\/completions$/, '');
	return AI_SERVERS.find((server) => server.baseUrl === root) ?? null;
}

/** Whether a saved key may stay, by the server's rule: only for the same address, slashes at the end aside. */
export function sameBaseUrl(entered: string | null, saved: string | null): boolean {
	const plain = (url: string | null) => (url ?? '').trim().replace(/\/+$/, '');
	return plain(entered) === plain(saved);
}

/** Every model id the server lists today. No key is sent, and no referrer. */
export async function listAiServerModels(
	server: AiServer,
	fetcher: typeof fetch = fetch
): Promise<string[]> {
	const response = await fetcher(server.modelsUrl, {
		referrerPolicy: 'no-referrer',
		signal: AbortSignal.timeout(LIST_TIMEOUT_MS)
	});
	if (!response.ok) throw new Error(`${server.name} answered ${response.status}`);
	const body = (await response.json()) as { data?: { id?: unknown }[] } | null;
	const ids = (Array.isArray(body?.data) ? body.data : [])
		.map((model) => model?.id)
		.filter((id): id is string => typeof id === 'string' && id !== '');
	if (ids.length === 0) throw new Error(`${server.name} listed no models`);
	return [...new Set(ids)].sort();
}
