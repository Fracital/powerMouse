import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import esbuild from 'esbuild';
import { EdgeBundleClient } from '../../dist/vdom.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const swBundlePath = `${outDir}sw-edge-bundle-compression.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export {
				decodePageBundleRequest,
				decodePageBundleStream,
				deriveResponseKey,
				encodePageBundleFrame,
				encodeTrailerPayload,
				inflatePageBundleEntry,
				PB_ENCODING_BROTLI,
				PB_ENCODING_GZIP,
				PB_ENCODING_RAW,
				PB_ENTRY_TYPE,
				PB_FLAG,
				pbBrotliSupported,
				pbGzipSupported,
				pbNativeBrotliSupported,
				resetBrotliDecWasmForTest,
				setBrotliDecoderPreferenceForTest,
			} from './src/edgeBundleWire.ts';
			export { SwEdgeBundleManager } from './src/server/edgeBundle.ts';
			export {
				encodeReadyStatePayload,
				readyBundleDigest,
			} from './src/readyStateWire.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: swBundlePath,
	logLevel: 'silent',
});
const {
	decodePageBundleRequest,
	decodePageBundleStream,
	deriveResponseKey,
	encodePageBundleFrame,
	encodeTrailerPayload,
	inflatePageBundleEntry,
	PB_ENCODING_BROTLI,
	PB_ENCODING_GZIP,
	PB_ENCODING_RAW,
	PB_ENTRY_TYPE,
	PB_FLAG,
	pbBrotliSupported,
	pbGzipSupported,
	resetBrotliDecWasmForTest,
	setBrotliDecoderPreferenceForTest,
	SwEdgeBundleManager,
	encodeReadyStatePayload,
	readyBundleDigest,
} = await import(pathToFileURL(swBundlePath).href);

const key = new Uint8Array(16).map((_, i) => i * 7 + 3);
const respKey = deriveResponseKey(key);
const enc = new TextEncoder();
const js = enc.encode('export function f(a,b){return a+b;}\n'.repeat(400));

function frame(
	entryType,
	encoding,
	payload,
	finalUrl = 'https://site.test/a.js',
	contentType = 'text/javascript',
) {
	return encodePageBundleFrame(
		{
			entryType,
			encoding,
			status: 200,
			urlHash: 1n,
			finalUrl,
			contentType,
			payload,
		},
		respKey,
	);
}

function concat(parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

test('node has brotli and gzip DecompressionStream', () => {
	assert.equal(pbBrotliSupported(), true);
	assert.equal(pbGzipSupported(), true);
});

test('brotli and gzip entries round trip through decodePageBundleStream, raw untouched', async () => {
	const packedBr = new Uint8Array(brotliCompressSync(js));
	const cssRaw = enc.encode('body{color:#222;margin:0}\n'.repeat(120));
	const packedGz = new Uint8Array(gzipSync(cssRaw));
	assert.ok(packedBr.length < js.length / 10);
	assert.ok(packedGz.length < cssRaw.length / 5);
	const woff = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3]);
	const stream = concat([
		frame(PB_ENTRY_TYPE.JS, PB_ENCODING_BROTLI, packedBr),
		frame(
			PB_ENTRY_TYPE.CSS,
			PB_ENCODING_GZIP,
			packedGz,
			'https://site.test/a.css',
			'text/css',
		),
		frame(
			PB_ENTRY_TYPE.FONT,
			PB_ENCODING_RAW,
			woff,
			'https://site.test/f.woff2',
			'font/woff2',
		),
	]);
	const seen = [];
	const res = await decodePageBundleStream(stream, respKey, (e) => {
		seen.push(e.entryType);
	});
	assert.deepEqual(seen, [
		PB_ENTRY_TYPE.JS,
		PB_ENTRY_TYPE.CSS,
		PB_ENTRY_TYPE.FONT,
	]);
	assert.equal(res.entries[0].encoding, PB_ENCODING_RAW);
	assert.deepEqual(res.entries[0].payload, js);
	assert.equal(res.entries[1].encoding, PB_ENCODING_RAW);
	assert.deepEqual(res.entries[1].payload, cssRaw);
	assert.deepEqual(res.entries[2].payload, woff);
});

test('brotli and gzip frames split across chunks still inflate in order', async () => {
	const packedBr = new Uint8Array(brotliCompressSync(js));
	const cssRaw = enc.encode('.btn{padding:8px}\n'.repeat(100));
	const packedGz = new Uint8Array(gzipSync(cssRaw));
	const whole = concat([
		frame(PB_ENTRY_TYPE.JS, PB_ENCODING_BROTLI, packedBr),
		frame(
			PB_ENTRY_TYPE.CSS,
			PB_ENCODING_GZIP,
			packedGz,
			'https://site.test/a.css',
			'text/css',
		),
	]);
	const chunks = new ReadableStream({
		start(c) {
			for (let i = 0; i < whole.length; i += 5)
				c.enqueue(whole.subarray(i, i + 5));
			c.close();
		},
	});
	const res = await decodePageBundleStream(chunks, respKey);
	assert.deepEqual(
		res.entries.map((e) => e.entryType),
		[PB_ENTRY_TYPE.JS, PB_ENTRY_TYPE.CSS],
	);
	assert.deepEqual(res.entries[0].payload, js);
	assert.deepEqual(res.entries[1].payload, cssRaw);
});

test('length bomb is refused at the size cap for brotli and gzip', async () => {
	const brBomb = new Uint8Array(
		brotliCompressSync(new Uint8Array(4 * 1024 * 1024)),
	);
	assert.ok(brBomb.length < 4096);
	const brEntry = {
		entryType: PB_ENTRY_TYPE.JS,
		encoding: PB_ENCODING_BROTLI,
		status: 200,
		urlHash: 1n,
		finalUrl: 'https://site.test/b.js',
		contentType: 'text/javascript',
		headers: [],
		payload: brBomb,
	};
	await assert.rejects(
		inflatePageBundleEntry(brEntry, 1024 * 1024),
		/inflates past/,
	);
	const brOk = await inflatePageBundleEntry(brEntry, 4 * 1024 * 1024);
	assert.equal(brOk.payload.length, 4 * 1024 * 1024);

	const gzBomb = new Uint8Array(gzipSync(new Uint8Array(4 * 1024 * 1024)));
	const gzEntry = {
		...brEntry,
		encoding: PB_ENCODING_GZIP,
		payload: gzBomb,
	};
	await assert.rejects(
		inflatePageBundleEntry(gzEntry, 1024 * 1024),
		/inflates past/,
	);
	const gzOk = await inflatePageBundleEntry(gzEntry, 4 * 1024 * 1024);
	assert.equal(gzOk.payload.length, 4 * 1024 * 1024);
});

test('tampered brotli/gzip payload and unknown encodings reject', async () => {
	const packedBr = new Uint8Array(brotliCompressSync(js));
	for (let i = 3; i < packedBr.length; i += 5) packedBr[i] ^= 0xa5;
	await assert.rejects(
		decodePageBundleStream(
			frame(PB_ENTRY_TYPE.JS, PB_ENCODING_BROTLI, packedBr),
			respKey,
		),
	);

	const packedGz = new Uint8Array(gzipSync(js));
	for (let i = 12; i < packedGz.length; i += 5) packedGz[i] ^= 0x5a;
	await assert.rejects(
		decodePageBundleStream(
			frame(PB_ENTRY_TYPE.JS, PB_ENCODING_GZIP, packedGz),
			respKey,
		),
	);

	await assert.rejects(
		decodePageBundleStream(frame(PB_ENTRY_TYPE.JS, 9, js), respKey),
		/Unsupported page bundle entry encoding 9/,
	);
	await assert.rejects(
		decodePageBundleStream(
			frame(PB_ENTRY_TYPE.JS, PB_ENCODING_BROTLI, new Uint8Array([0xff, 0xff])),
			respKey,
		),
	);
});

async function requestedFlags(options, requestFlags) {
	let flags = -1;
	const client = new EdgeBundleClient({
		...options,
		fetchImpl: async (_url, init) => {
			flags = decodePageBundleRequest(new Uint8Array(init.body)).flags;
			return new Response(new Uint8Array(0), { status: 200 });
		},
	});
	await client.fetchBundle({
		url: 'https://site.test/',
		key,
		flags: requestFlags,
	});
	return flags;
}

test('client enables brotli and gzip by default and honors opt-out', async () => {
	const def = await requestedFlags({});
	assert.equal(def & PB_FLAG.BROTLI, PB_FLAG.BROTLI);
	assert.equal(def & PB_FLAG.GZIP, PB_FLAG.GZIP);

	const none = await requestedFlags({ brotli: false, gzip: false });
	assert.equal(none & PB_FLAG.BROTLI, 0);
	assert.equal(none & PB_FLAG.GZIP, 0);

	const gzOnly = await requestedFlags({ brotli: false });
	assert.equal(gzOnly & PB_FLAG.BROTLI, 0);
	assert.equal(gzOnly & PB_FLAG.GZIP, PB_FLAG.GZIP);

	// Explicit request flag still wins when supported.
	const explicit = await requestedFlags(
		{ brotli: false, gzip: false },
		PB_FLAG.JS | PB_FLAG.BROTLI,
	);
	assert.equal(explicit & PB_FLAG.BROTLI, PB_FLAG.BROTLI);
	assert.equal(explicit & PB_FLAG.GZIP, 0);
});

test('WASM brotli path handles Chromium (no native brotli), bomb caps, and tamper', async () => {
	const packedBr = new Uint8Array(brotliCompressSync(js));
	const bombBr = new Uint8Array(
		brotliCompressSync(new Uint8Array(2 * 1024 * 1024)),
	);
	resetBrotliDecWasmForTest();
	setBrotliDecoderPreferenceForTest('wasm');
	try {
		// Inflate valid JS via WASM decoder.
		const inflated = await inflatePageBundleEntry({
			entryType: PB_ENTRY_TYPE.JS,
			encoding: PB_ENCODING_BROTLI,
			status: 200,
			urlHash: 1n,
			finalUrl: 'https://site.test/a.js',
			contentType: 'text/javascript',
			headers: [],
			payload: packedBr,
		});
		assert.equal(inflated.encoding, PB_ENCODING_RAW);
		assert.deepEqual(inflated.payload, js);

		// Enforce decoded cap inside WASM before allocating bomb.
		await assert.rejects(
			inflatePageBundleEntry(
				{
					entryType: PB_ENTRY_TYPE.JS,
					encoding: PB_ENCODING_BROTLI,
					status: 200,
					urlHash: 1n,
					finalUrl: 'https://site.test/bomb.js',
					contentType: 'text/javascript',
					headers: [],
					payload: bombBr,
				},
				512 * 1024,
			),
			/inflates past/,
		);

		// Reject corrupt/truncated stream via WASM decoder.
		await assert.rejects(
			inflatePageBundleEntry({
				entryType: PB_ENTRY_TYPE.JS,
				encoding: PB_ENCODING_BROTLI,
				status: 200,
				urlHash: 1n,
				finalUrl: 'https://site.test/bad.js',
				contentType: 'text/javascript',
				headers: [],
				payload: new Uint8Array([0xff, 0xff, 0xff]),
			}),
			/Invalid brotli stream/,
		);
	} finally {
		setBrotliDecoderPreferenceForTest('auto');
	}
});

test('Chromium simulation (DecompressionStream throws on brotli): WASM fallback still sets BROTLI and decodes', async () => {
	const Real = globalThis.DecompressionStream;
	globalThis.DecompressionStream = class extends Real {
		constructor(format) {
			if (format === 'brotli') {
				throw new TypeError('unsupported format: brotli');
			}
			super(format);
		}
	};
	try {
		const wire = await import(
			`${pathToFileURL(swBundlePath).href}?chromium=${Date.now()}`
		);
		const dist = await import(`../../dist/vdom.mjs?chromium=${Date.now()}`);
		assert.equal(wire.pbNativeBrotliSupported(), false);
		assert.equal(wire.pbBrotliSupported(), true);
		assert.equal(wire.pbGzipSupported(), true);

		let sentFlags = -1;
		const client = new dist.EdgeBundleClient({
			fetchImpl: async (_url, init) => {
				const req = wire.decodePageBundleRequest(new Uint8Array(init.body));
				sentFlags = req.flags;
				const packed = new Uint8Array(brotliCompressSync(js));
				const frameBytes = wire.encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.JS,
						encoding: PB_ENCODING_BROTLI,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://site.test/app.js',
						contentType: 'text/javascript',
						payload: packed,
					},
					req.responseKey,
				);
				return new Response(frameBytes, { status: 200 });
			},
		});
		const res = await client.fetchBundle({ url: 'https://site.test/' });
		assert.equal(sentFlags & PB_FLAG.BROTLI, PB_FLAG.BROTLI);
		assert.equal(sentFlags & PB_FLAG.GZIP, PB_FLAG.GZIP);
		assert.deepEqual(res.entries[0].payload, js);
	} finally {
		globalThis.DecompressionStream = Real;
	}
});

test('without DecompressionStream or WebAssembly, client drops both flags and refuses compressed frames', async () => {
	const RealDs = globalThis.DecompressionStream;
	const RealWasm = globalThis.WebAssembly;
	globalThis.DecompressionStream = class {
		constructor() {
			throw new TypeError('unsupported format');
		}
	};
	globalThis.WebAssembly = undefined;
	try {
		const wire = await import(
			`${pathToFileURL(swBundlePath).href}?nobr=${Date.now()}`
		);
		wire.resetBrotliDecWasmForTest();
		const dist = await import(`../../dist/vdom.mjs?nobr=${Date.now()}`);
		assert.equal(wire.pbBrotliSupported(), false);
		assert.equal(wire.pbGzipSupported(), false);
		let flags = -1;
		const client = new dist.EdgeBundleClient({
			brotli: true,
			gzip: true,
			fetchImpl: async (_url, init) => {
				flags = decodePageBundleRequest(new Uint8Array(init.body)).flags;
				return new Response(new Uint8Array(0), { status: 200 });
			},
		});
		await client.fetchBundle({
			url: 'https://site.test/',
			key,
			flags: PB_FLAG.JS | PB_FLAG.BROTLI | PB_FLAG.GZIP,
		});
		assert.equal(flags & PB_FLAG.BROTLI, 0);
		assert.equal(flags & PB_FLAG.GZIP, 0);
		assert.equal(flags & PB_FLAG.JS, PB_FLAG.JS);
		await assert.rejects(
			wire.inflatePageBundleEntry({
				entryType: 3,
				encoding: PB_ENCODING_GZIP,
				status: 200,
				urlHash: 1n,
				finalUrl: '',
				contentType: '',
				headers: [],
				payload: new Uint8Array([1]),
			}),
			/unavailable/,
		);
	} finally {
		globalThis.DecompressionStream = RealDs;
		globalThis.WebAssembly = RealWasm;
	}
});

test('SW SwEdgeBundleManager negotiates compression, inflates Brotli/Gzip frames, and verifies READY_STATE', async () => {
	const htmlBody = enc.encode('<html><body><h1>Hello</h1></body></html>');
	const cssBody = enc.encode('h1{color:#0af}\n'.repeat(50));
	const jsBody = js;

	const manager = new SwEdgeBundleManager({
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			assert.equal(req.flags & PB_FLAG.BROTLI, PB_FLAG.BROTLI);
			assert.equal(req.flags & PB_FLAG.GZIP, PB_FLAG.GZIP);
			const frames = concat([
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_BROTLI,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://sw.test/',
						contentType: 'text/html',
						payload: new Uint8Array(brotliCompressSync(htmlBody)),
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.CSS,
						encoding: PB_ENCODING_GZIP,
						status: 200,
						urlHash: 2n,
						finalUrl: 'https://sw.test/a.css',
						contentType: 'text/css',
						payload: new Uint8Array(gzipSync(cssBody)),
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.JS,
						encoding: PB_ENCODING_BROTLI,
						status: 200,
						urlHash: 3n,
						finalUrl: 'https://sw.test/app.js',
						contentType: 'text/javascript',
						payload: new Uint8Array(brotliCompressSync(jsBody)),
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: encodeTrailerPayload({
							totalEntries: 3,
							edgeElapsedMs: 2,
							skippedCached: 0,
						}),
					},
					req.responseKey,
				),
			]);
			return new Response(frames, { status: 200 });
		},
	});

	const nav = await manager.fetchNavigation({
		url: new URL('https://sw.test/'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(nav);
	await nav.background;
	assert.equal(await nav.response.text(), new TextDecoder().decode(htmlBody));
	const cssResp = await manager.matchSubresource('https://sw.test/a.css');
	assert.ok(cssResp);
	assert.equal(await cssResp.text(), new TextDecoder().decode(cssBody));
	const jsResp = await manager.matchSubresource('https://sw.test/app.js');
	assert.ok(jsResp);
	assert.equal(await jsResp.text(), new TextDecoder().decode(jsBody));

	// Ready-state marker verification in SW: tampered snapshot falls back to plain HTML.
	const snapshotBytes = enc.encode(
		JSON.stringify({
			version: 1,
			html: '<html><body>ready</body></html>',
			title: 'Ready',
			finalUrl: 'https://sw.test/ready',
			executedScripts: [],
			inlineStyles: [],
			ssrNodeCount: 2,
		}),
	);
	const stateBytes = enc.encode('{"version":1}');
	const goodDigest = await readyBundleDigest(snapshotBytes, stateBytes);
	const markerBytes = encodeReadyStatePayload({
		version: 1,
		rule: 'static-dom-loaded',
		firedBy: ['selector'],
		elapsedMs: 1,
		nodeCount: 2,
		singleUse: false,
		capturedAt: Date.now(),
		ttlMs: 60_000,
		digest: goodDigest,
	});
	const tamperedSnapshot = snapshotBytes.slice();
	tamperedSnapshot[10] ^= 0x20;
	const plainFallback = enc.encode('<html><body>plain fallback</body></html>');

	const swReady = new SwEdgeBundleManager({
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			const frames = concat([
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.READY_STATE,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://sw.test/ready',
						contentType: 'application/json',
						payload: markerBytes,
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.STATE_HYDRATE,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://sw.test/ready',
						contentType: 'application/json',
						payload: stateBytes,
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.DOM_SNAPSHOT,
						encoding: PB_ENCODING_BROTLI,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://sw.test/ready',
						contentType: 'application/json',
						payload: new Uint8Array(brotliCompressSync(tamperedSnapshot)),
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_BROTLI,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://sw.test/ready',
						contentType: 'text/html',
						payload: new Uint8Array(brotliCompressSync(plainFallback)),
					},
					req.responseKey,
				),
			]);
			return new Response(frames, { status: 200 });
		},
	});
	const navFallback = await swReady.fetchNavigation({
		url: new URL('https://sw.test/ready'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(navFallback);
	await navFallback.background;
	assert.equal(
		await navFallback.response.text(),
		new TextDecoder().decode(plainFallback),
	);
});

test('EdgeBundleClient and SwEdgeBundleManager keep PB_FLAG.SSR off by default while asset flags and Brotli stay on, and toggle via setReadyState', async () => {
	const requests = [];
	const respondEmptyBundle = async (_endpoint, init) => {
		const req = decodePageBundleRequest(new Uint8Array(init.body));
		requests.push(req);
		const htmlPayload = enc.encode('<html><body>ok</body></html>');
		const frames = concat([
			encodePageBundleFrame(
				{
					entryType: PB_ENTRY_TYPE.HTML,
					encoding: PB_ENCODING_RAW,
					status: 200,
					urlHash: 1n,
					finalUrl: req.url,
					contentType: 'text/html',
					payload: htmlPayload,
				},
				req.responseKey,
			),
			encodePageBundleFrame(
				{
					entryType: PB_ENTRY_TYPE.TRAILER,
					encoding: PB_ENCODING_RAW,
					status: 200,
					urlHash: 0n,
					finalUrl: '',
					contentType: '',
					payload: encodeTrailerPayload({
						totalEntries: 1,
						edgeElapsedMs: 1,
						skippedCached: 0,
					}),
				},
				req.responseKey,
			),
		]);
		return new Response(frames, { status: 200 });
	};

	const assetMask = PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.FONTS | PB_FLAG.ICONS;

	const clientDefault = new EdgeBundleClient({ fetchImpl: respondEmptyBundle });
	assert.equal(clientDefault.isReadyStateEnabled(), false);
	await clientDefault.fetchBundle({ url: 'https://www.youtube.com/' });
	assert.equal(requests[0].flags & PB_FLAG.SSR, 0);
	assert.equal(requests[0].flags & assetMask, assetMask);
	assert.equal((requests[0].flags & PB_FLAG.BROTLI) !== 0, true);

	clientDefault.setReadyState(true);
	assert.equal(clientDefault.isReadyStateEnabled(), true);
	await clientDefault.fetchBundle({ url: 'https://www.youtube.com/' });
	assert.equal((requests[1].flags & PB_FLAG.SSR) !== 0, true);
	assert.equal(requests[1].flags & assetMask, assetMask);
	assert.equal((requests[1].flags & PB_FLAG.BROTLI) !== 0, true);

	clientDefault.setReadyState(false);
	assert.equal(clientDefault.isReadyStateEnabled(), false);
	await clientDefault.fetchBundle({ url: 'https://www.youtube.com/' });
	assert.equal(requests[2].flags & PB_FLAG.SSR, 0);
	assert.equal(requests[2].flags & assetMask, assetMask);
	assert.equal((requests[2].flags & PB_FLAG.BROTLI) !== 0, true);

	const clientOptIn = new EdgeBundleClient({
		fetchImpl: respondEmptyBundle,
		readyState: true,
	});
	assert.equal(clientOptIn.isReadyStateEnabled(), true);
	await clientOptIn.fetchBundle({ url: 'https://www.youtube.com/' });
	assert.equal((requests[3].flags & PB_FLAG.SSR) !== 0, true);

	const swDefault = new SwEdgeBundleManager({
		fetchImpl: respondEmptyBundle,
		viewport: {
			width: 1440,
			height: 900,
			dpr: 2,
			screenWidth: 2560,
			screenHeight: 1440,
			userAgent:
				'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
			acceptLanguage: 'en-US,en;q=0.9',
		},
	});
	assert.equal(swDefault.isReadyStateEnabled(), false);
	const nav = await swDefault.fetchNavigation({
		url: new URL('https://discord.com/login'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(nav);
	await nav.background;
	assert.equal(requests[4].flags & PB_FLAG.SSR, 0);
	assert.equal(requests[4].flags & assetMask, assetMask);
	assert.equal((requests[4].flags & PB_FLAG.BROTLI) !== 0, true);
	const hdrMap = new Map(
		requests[4].headers.map(([k, v]) => [k.toLowerCase(), v]),
	);
	assert.match(hdrMap.get('user-agent') || '', /Chrome\/134/);
	assert.equal(hdrMap.get('sec-ch-viewport-width'), '1440');
	assert.equal(hdrMap.get('sec-ch-viewport-height'), '900');
	assert.equal(hdrMap.get('sec-ch-dpr'), '2');
	assert.equal(
		hdrMap.get('x-stomp-viewport'),
		'1440x900;dpr=2;sw=2560;sh=1440',
	);

	swDefault.setReadyState(true);
	assert.equal(swDefault.isReadyStateEnabled(), true);
	const navOn = await swDefault.fetchNavigation({
		url: new URL('https://discord.com/login'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(navOn);
	await navOn.background;
	assert.equal((requests[5].flags & PB_FLAG.SSR) !== 0, true);
	assert.equal(requests[5].flags & assetMask, assetMask);
	assert.equal((requests[5].flags & PB_FLAG.BROTLI) !== 0, true);
});
