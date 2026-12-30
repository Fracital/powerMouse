import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('nativeBridge decodes bodies, normalizes stats, checks bridge shape, and chunks large base64 bodies', async () => {
	const {
		decodeNativeBody,
		hasNativeBridge,
		getNativeStats,
		getNativeHolyWispRuntime,
		nativeFetch,
		nativeBatchFetch,
	} = await loadModule('src/controller/nativeBridge.ts');

	assert.deepEqual(Array.from(decodeNativeBody('')), []);
	assert.deepEqual(Array.from(decodeNativeBody('AQID')), [1, 2, 3]);

	const prev = globalThis.__stompNative;
	try {
		delete globalThis.__stompNative;
		assert.equal(hasNativeBridge(), false);
		assert.equal(await getNativeStats(), null);
		assert.equal(await getNativeHolyWispRuntime(), null);
		assert.equal(await nativeFetch('https://example.com/'), null);
		assert.equal(
			await nativeBatchFetch([{ url: 'https://example.com/' }]),
			null,
		);

		// Incomplete bridge object is rejected
		globalThis.__stompNative = { stats: async () => ({}) };
		assert.equal(hasNativeBridge(), false);

		const seen = [];
		globalThis.__stompNative = {
			version: '1.0',
			async stats() {
				return {
					threads: '4',
					active: Number.NaN,
					queued: Number.POSITIVE_INFINITY,
					completed: 10,
					failed: 'bad',
					rss_kb: 2048,
					uptime_ms: 5000,
				};
			},
			async runtime() {
				return { ws_url: 'ws://127.0.0.1:8080/wisp/' };
			},
			async fetch(req) {
				seen.push(req);
				return {
					ok: true,
					status: 200,
					finalUrl: req.url,
					contentType: 'text/plain',
					headers: {},
					bodyBase64: req.bodyBase64 ?? '',
					elapsedMs: 1,
					workerTid: 1,
					error: null,
				};
			},
			async batchFetch(reqs) {
				return reqs.map((req) => {
					seen.push(req);
					return {
						ok: true,
						status: 200,
						finalUrl: req.url,
						contentType: 'text/plain',
						headers: {},
						bodyBase64: req.bodyBase64 ?? '',
						elapsedMs: 1,
						workerTid: 1,
						error: null,
					};
				});
			},
		};

		assert.equal(hasNativeBridge(), true);
		assert.deepEqual(await getNativeStats(), {
			threads: 4,
			active: 0,
			queued: 0,
			completed: 10,
			failed: 0,
			rssKb: 2048,
			uptimeMs: 5000,
		});
		assert.deepEqual(await getNativeHolyWispRuntime(), {
			ws_url: 'ws://127.0.0.1:8080/wisp/',
		});

		// Large body > 0x4000 chunk size round-trips cleanly
		const large = new Uint8Array(0x4000 * 2 + 123);
		for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
		const res = await nativeFetch('https://example.com/upload', {
			method: 'POST',
			body: large,
			timeoutMs: 5000,
		});
		assert.deepEqual(decodeNativeBody(res.bodyBase64), large);

		// Batch fetch encodes string UTF-8 and empty string body
		const batch = await nativeBatchFetch([
			{ url: 'https://example.com/a', body: 'hi \u00e9' },
			{ url: 'https://example.com/b', body: '' },
		]);
		assert.equal(
			new TextDecoder().decode(decodeNativeBody(batch[0].bodyBase64)),
			'hi \u00e9',
		);
		assert.equal(batch[1].bodyBase64, '');
		assert.equal(seen.length, 3);
	} finally {
		if (prev === undefined) delete globalThis.__stompNative;
		else globalThis.__stompNative = prev;
	}
});

test('holywisp exports Wisp v2 constants and compiles domain matchers', async () => {
	const {
		WISP_CONNECT,
		WISP_DATA,
		WISP_INFO,
		EXT_TRANSPARENT_HTTP,
		compileDomainMatcher,
	} = await loadModule('src/transport/holywisp.ts');

	assert.equal(WISP_CONNECT, 0x01);
	assert.equal(WISP_DATA, 0x02);
	assert.equal(WISP_INFO, 0x05);
	assert.equal(EXT_TRANSPARENT_HTTP, 0xe5);

	const match = compileDomainMatcher(['exact.example', '*.sub.example']);
	assert.equal(match('exact.example'), true);
	assert.equal(match('a.sub.example'), true);
	assert.equal(match('sub.example'), false);
	assert.equal(match('other.example'), false);
});
