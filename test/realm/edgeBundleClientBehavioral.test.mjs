import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				EdgeBundleClient,
				PB_ENTRY_TYPE,
				PB_ENCODING_RAW,
				decodePageBundleRequest,
				encodePageBundleFrame,
			} from './src/vdom/EdgeBundleClient.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	EdgeBundleClient,
	PB_ENTRY_TYPE,
	PB_ENCODING_RAW,
	decodePageBundleRequest,
	encodePageBundleFrame,
} = mod;

describe('src/vdom/EdgeBundleClient.ts behavioral', () => {
	test('manages readyState toggle, negative backoff on 404/503, resetBackoff, and missing wisp error', async () => {
		let calls = 0;
		const client = new EdgeBundleClient({
			endpoint: 'https://edge.test/_pb',
			backoffMs: 10_000,
			fetchImpl: async () => {
				calls += 1;
				return new Response(null, { status: 404 });
			},
		});

		assert.equal(client.isReadyStateEnabled(), false);
		client.setReadyState(true);
		assert.equal(client.isReadyStateEnabled(), true);
		assert.equal(client.isBackedOff(), false);

		await assert.rejects(
			() => client.fetchBundle({ url: 'https://site.test/' }),
			/Edge bundle HTTP 404/,
		);
		assert.equal(calls, 1);
		assert.equal(client.isBackedOff(), true);

		await assert.rejects(
			() => client.fetchBundle({ url: 'https://site.test/' }),
			/in negative backoff/,
		);
		assert.equal(calls, 1);

		client.resetBackoff();
		assert.equal(client.isBackedOff(), false);

		await assert.rejects(
			() =>
				client.fetchBundle({
					url: 'https://site.test/',
					transport: 'wisp',
				}),
			/Wisp transport requested but not configured/,
		);
	});

	test('fetchBundle decodes XOR-masked HTTP response and populates preloadedCache, cacheManifest, and callbacks', async () => {
		const preloaded = new Map();
		const cachedSubresources = [];
		const seenEntries = [];

		const client = new EdgeBundleClient({
			endpoint: 'https://edge.test/_pb',
			preloadedCache: {
				set(url, entry) {
					preloaded.set(url, entry);
				},
			},
			onSubresourceCached(url, status, contentType, headers, body) {
				cachedSubresources.push({ url, status, contentType, headers, body });
			},
			fetchImpl: async (_url, init) => {
				const reqBytes = new Uint8Array(init.body);
				const decoded = decodePageBundleRequest(reqBytes);
				assert.equal(decoded.url, 'https://site.test/page');

				const frame = encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.JS,
						status: 200,
						encoding: PB_ENCODING_RAW,
						finalUrl: 'https://site.test/app.js',
						contentType: 'application/javascript',
						headers: [['content-type', 'application/javascript']],
						payload: new TextEncoder().encode('console.log("ok");'),
					},
					decoded.responseKey,
				);
				return new Response(frame, {
					status: 200,
					headers: { 'content-type': 'application/octet-stream' },
				});
			},
		});

		await client.fetchBundle({ url: 'https://site.test/page' }, (entry) => {
			seenEntries.push(entry);
		});

		assert.equal(seenEntries.length, 1);
		assert.equal(seenEntries[0].finalUrl, 'https://site.test/app.js');
		assert.equal(preloaded.has('https://site.test/app.js'), true);
		assert.equal(cachedSubresources.length, 1);
		assert.equal(cachedSubresources[0].status, 200);
		assert.equal(client.cacheManifest.getHashes().length, 1);
	});
});
