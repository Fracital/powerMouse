import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { WebRequests } = await loadModule('src/server/extensions/webRequest.ts');

describe('src/server/extensions/webRequest dispatch store guard', () => {
	test('fast-skips canonical non-store URLs while blocking Web Store and invalid URLs', async () => {
		const wr = new WebRequests();
		await wr.register(
			'ctx1',
			'ch1',
			'ext1',
			[{ event: 'onCompleted', urls: ['<all_urls>'], blocking: false }],
			false,
		);

		const seen = [];
		const enabled = (_ext, url) => {
			seen.push(url);
			return false;
		};

		await wr.dispatch(
			'ch1',
			'onCompleted',
			{
				url: 'https://chromewebstore.google.com/detail/abc',
				type: 'main_frame',
				tabId: 1,
			},
			enabled,
		);
		await wr.dispatch(
			'ch1',
			'onCompleted',
			{
				url: 'https://chrome.google.com/webstore/detail/abc',
				type: 'main_frame',
				tabId: 1,
			},
			enabled,
		);
		await wr.dispatch(
			'ch1',
			'onCompleted',
			{
				url: 'https://site.example/page',
				initiator: 'https://chromewebstore.google.com',
				type: 'xmlhttprequest',
				tabId: 1,
			},
			enabled,
		);
		await wr.dispatch(
			'ch1',
			'onCompleted',
			{ url: 'not a valid url', type: 'xmlhttprequest', tabId: 1 },
			enabled,
		);
		await wr.dispatch(
			'ch1',
			'onCompleted',
			{ url: 'https://site.example/app.js', type: 'script', tabId: 1 },
			enabled,
		);
		await wr.dispatch(
			'ch1',
			'onCompleted',
			{
				url: 'https://other.example:8443/api',
				type: 'xmlhttprequest',
				tabId: 1,
			},
			enabled,
		);

		assert.deepEqual(seen, [
			'https://site.example/app.js',
			'https://other.example:8443/api',
		]);
	});
});
