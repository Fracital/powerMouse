import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadNativeBridge() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					decodeNativeBody,
					hasNativeBridge,
					getNativeStats,
					getNativeHolyWispRuntime,
					nativeFetch,
					nativeBatchFetch,
				} from './src/controller/nativeBridge.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('nativeBridge: returns false/null when __stompNative is absent or incomplete', async () => {
	const mod = await loadNativeBridge();
	const prev = globalThis.__stompNative;
	try {
		delete globalThis.__stompNative;
		assert.equal(mod.hasNativeBridge(), false);
		assert.equal(await mod.getNativeStats(), null);
		assert.equal(await mod.getNativeHolyWispRuntime(), null);
		assert.equal(await mod.nativeFetch('https://a.example/'), null);
		assert.equal(
			await mod.nativeBatchFetch([{ url: 'https://a.example/' }]),
			null,
		);

		globalThis.__stompNative = { stats: () => {} };
		assert.equal(mod.hasNativeBridge(), false);
		assert.deepEqual([...mod.decodeNativeBody('')], []);
	} finally {
		if (prev === undefined) delete globalThis.__stompNative;
		else globalThis.__stompNative = prev;
	}
});

test('nativeBridge: normalizes stats, encodes request bodies, and decodes base64', async () => {
	const mod = await loadNativeBridge();
	const prev = globalThis.__stompNative;
	const seen = [];
	globalThis.__stompNative = {
		version: '1.0.0',
		stats: async () => ({
			threads: '4',
			active: 1,
			queued: Number.NaN,
			completed: 10,
			failed: 0,
			rss_kb: 2048,
			uptime_ms: 5000,
		}),
		runtime: async () => ({ pid: 42 }),
		fetch: async (req) => {
			seen.push(req);
			return {
				ok: true,
				status: 200,
				finalUrl: req.url,
				contentType: 'text/plain',
				headers: {},
				bodyBase64: btoa('ok'),
				elapsedMs: 1,
				workerTid: 2,
				error: null,
			};
		},
		batchFetch: async (reqs) => {
			seen.push(...reqs);
			return reqs.map((req) => ({
				ok: true,
				status: 200,
				finalUrl: req.url,
				contentType: 'text/plain',
				headers: {},
				bodyBase64: '',
				elapsedMs: 1,
				workerTid: 2,
				error: null,
			}));
		},
	};
	try {
		assert.equal(mod.hasNativeBridge(), true);
		assert.deepEqual(await mod.getNativeStats(), {
			threads: 4,
			active: 1,
			queued: 0,
			completed: 10,
			failed: 0,
			rssKb: 2048,
			uptimeMs: 5000,
		});
		assert.deepEqual(await mod.getNativeHolyWispRuntime(), { pid: 42 });

		const res = await mod.nativeFetch('https://a.example/post', {
			method: 'POST',
			headers: { 'x-a': '1' },
			body: 'hello',
			timeoutMs: 1000,
		});
		assert.equal(res?.status, 200);
		assert.deepEqual([...mod.decodeNativeBody(res.bodyBase64)], [111, 107]);
		assert.equal(seen[0].bodyBase64, btoa('hello'));

		const batch = await mod.nativeBatchFetch([
			{ url: 'https://a.example/1' },
			{ url: 'https://a.example/2', body: new Uint8Array([1, 2, 3]) },
		]);
		assert.equal(batch?.length, 2);
		assert.deepEqual([...mod.decodeNativeBody(seen[2].bodyBase64)], [1, 2, 3]);
	} finally {
		if (prev === undefined) delete globalThis.__stompNative;
		else globalThis.__stompNative = prev;
	}
});
