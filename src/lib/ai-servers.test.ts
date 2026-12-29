import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AI_SERVERS, aiServerFor, listAiServerModels, sameBaseUrl } from './ai-servers';

const trustedRouter = AI_SERVERS.find((server) => server.name === 'TrustedRouter')!;

describe('aiServerFor', () => {
	test('recognises each server by its base URL', () => {
		for (const server of AI_SERVERS) {
			assert.equal(aiServerFor(server.baseUrl), server);
			assert.equal(aiServerFor(`${server.baseUrl}/`), server);
			assert.equal(aiServerFor(`${server.baseUrl}/chat/completions`), server);
		}
	});

	test('leaves every other address alone', () => {
		assert.equal(aiServerFor(null), null);
		assert.equal(aiServerFor(''), null);
		assert.equal(aiServerFor('https://api.openai.com/v1'), null);
		assert.equal(aiServerFor('https://api.trustedrouter.com.example.net/v1'), null);
	});
});

describe('sameBaseUrl', () => {
	test('keeps a saved key for its own address only', () => {
		const [openRouter] = AI_SERVERS;
		assert.equal(sameBaseUrl(openRouter.baseUrl, openRouter.baseUrl), true);
		assert.equal(sameBaseUrl(` ${openRouter.baseUrl}/ `, openRouter.baseUrl), true);
		assert.equal(sameBaseUrl('', null), true);
		assert.equal(sameBaseUrl(trustedRouter.baseUrl, openRouter.baseUrl), false);
		assert.equal(sameBaseUrl(trustedRouter.baseUrl, null), false);
	});
});

describe('listAiServerModels', () => {
	test('returns the whole list, sorted, without sending a key or a referrer', async () => {
		const calls: { url: string; init?: RequestInit }[] = [];
		// As long as the real list, so a cap would show.
		const ids = Array.from({ length: 1_200 }, (_, index) => `vendor/model-${1_200 - index}`);
		const fetcher = (async (url: string, init?: RequestInit) => {
			calls.push({ url, init });
			return Response.json({ data: [...ids.map((id) => ({ id, name: id })), { id: ids[0] }, {}] });
		}) as unknown as typeof fetch;

		assert.deepEqual(await listAiServerModels(trustedRouter, fetcher), [...ids].sort());
		assert.equal(calls[0].url, 'https://api.trustedrouter.com/v1/models?output_modalities=text');
		assert.equal(calls[0].init?.headers, undefined);
		assert.equal(calls[0].init?.referrerPolicy, 'no-referrer');
	});

	test('says so when the list cannot be read', async () => {
		const answer = (response: Response) => (async () => response) as unknown as typeof fetch;

		await assert.rejects(
			listAiServerModels(trustedRouter, answer(new Response('busy', { status: 503 }))),
			/TrustedRouter answered 503/
		);
		await assert.rejects(
			listAiServerModels(trustedRouter, answer(Response.json({ data: [] }))),
			/listed no models/
		);
	});
});
