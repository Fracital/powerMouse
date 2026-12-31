import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

test('transportConsole reads debug flag safely and routes info/warn notes', async () => {
	const mod = await bundleAndImport('src/controller/transportConsole.ts');
	const origLS = globalThis.localStorage;
	const origInfo = console.info;
	const origWarn = console.warn;

	const infos = [];
	const warns = [];
	console.info = (t) => infos.push(t);
	console.warn = (t) => warns.push(t);

	try {
		assert.equal(mod.DEBUG_TRANSPORT_KEY, 'stomp:debug-transport');

		Reflect.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: { getItem: (k) => (k === mod.DEBUG_TRANSPORT_KEY ? '1' : null) },
		});
		assert.equal(mod.debugTransportStored(), true);

		Reflect.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: { getItem: () => '0' },
		});
		assert.equal(mod.debugTransportStored(), false);

		Reflect.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: {
				getItem() {
					throw new Error('blocked');
				},
			},
		});
		assert.equal(mod.debugTransportStored(), false);

		mod.printNote({ level: 'info', text: 'hello' });
		mod.printNote({ level: 'warn', text: 'careful' });
		assert.deepEqual(infos, ['hello']);
		assert.deepEqual(warns, ['careful']);
	} finally {
		console.info = origInfo;
		console.warn = origWarn;
		if (origLS === undefined) delete globalThis.localStorage;
		else
			Reflect.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				value: origLS,
			});
	}
});

test('nativeBridge guards presence, normalizes stats, and base64-encodes/decodes bodies', async () => {
	const mod = await bundleAndImport('src/controller/nativeBridge.ts');
	const origBridge = globalThis.__stompNative;

	try {
		delete globalThis.__stompNative;
		assert.equal(mod.hasNativeBridge(), false);
		assert.equal(await mod.getNativeStats(), null);
		assert.equal(await mod.getNativeHolyWispRuntime(), null);
		assert.equal(await mod.nativeFetch('https://a.test/'), null);
		assert.equal(
			await mod.nativeBatchFetch([{ url: 'https://a.test/' }]),
			null,
		);

		// Partial bridge object is rejected.
		globalThis.__stompNative = { stats: async () => ({}) };
		assert.equal(mod.hasNativeBridge(), false);

		let lastFetch;
		let lastBatch;
		let statsAnswer = {
			threads: '4',
			active: 2,
			queued: Number.NaN,
			completed: 10,
			failed: 'bad',
			rss_kb: 2048,
			uptime_ms: '5000',
		};
		let runtimeAnswer = { mode: 'native' };

		globalThis.__stompNative = {
			version: '1.0',
			stats: async () => statsAnswer,
			runtime: async () => runtimeAnswer,
			fetch: async (req) => {
				lastFetch = req;
				return { ok: true, status: 200 };
			},
			batchFetch: async (reqs) => {
				lastBatch = reqs;
				return reqs.map(() => ({ ok: true, status: 200 }));
			},
		};

		assert.equal(mod.hasNativeBridge(), true);
		assert.deepEqual(await mod.getNativeStats(), {
			threads: 4,
			active: 2,
			queued: 0,
			completed: 10,
			failed: 0,
			rssKb: 2048,
			uptimeMs: 5000,
		});

		statsAnswer = [];
		assert.equal(await mod.getNativeStats(), null);

		assert.deepEqual(await mod.getNativeHolyWispRuntime(), { mode: 'native' });
		runtimeAnswer = [];
		assert.equal(await mod.getNativeHolyWispRuntime(), null);

		// String body encoding and decoding round-trip.
		await mod.nativeFetch('https://a.test/post', {
			method: 'POST',
			headers: { 'x-a': '1' },
			body: 'hello world',
			timeoutMs: 1200,
		});
		assert.equal(lastFetch.url, 'https://a.test/post');
		assert.equal(lastFetch.method, 'POST');
		assert.equal(lastFetch.timeoutMs, 1200);
		assert.equal(
			new TextDecoder().decode(mod.decodeNativeBody(lastFetch.bodyBase64)),
			'hello world',
		);
		assert.equal(mod.decodeNativeBody('').byteLength, 0);

		// Multi-chunk (>16KB) binary body round-trip via batchFetch.
		const large = new Uint8Array(20000);
		for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
		await mod.nativeBatchFetch([
			{ url: 'https://a.test/1', body: '' },
			{ url: 'https://a.test/2', body: large },
		]);
		assert.equal(lastBatch[0].bodyBase64, '');
		assert.deepEqual(mod.decodeNativeBody(lastBatch[1].bodyBase64), large);
	} finally {
		if (origBridge === undefined) delete globalThis.__stompNative;
		else globalThis.__stompNative = origBridge;
	}
});
