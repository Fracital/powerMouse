import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}edge-bundle-hardening.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export { fnv1a64UrlHash as pureHash } from './src/edgeBundleHash.ts';
			export {
				applyCompressionFlags,
				decodePageBundleRequest,
				encodePageBundleFrame,
				encodeTrailerPayload,
				fnv1a64UrlHash as wireHash,
				initBrotliDecWasmAsync,
				PB_ENCODING_RAW,
				PB_ENTRY_TYPE,
				PB_FLAG,
				resetBrotliDecWasmForTest,
				setBrotliDecoderPreferenceForTest,
			} from './src/edgeBundleWire.ts';
			export { SwEdgeBundleManager } from './src/server/edgeBundle.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

function concat(parts) {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

function refFnv1a64(str) {
	const bytes = new TextEncoder().encode(str);
	let h = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < bytes.length; i++) {
		h ^= BigInt(bytes[i]);
		h = (h * prime) & mask;
	}
	return h;
}

test('edgeBundleHash is bit-exact with TextEncoder UTF-8 including surrogates and lone surrogates', async () => {
	const mod = await import(pathToFileURL(bundlePath).href);
	assert.equal(mod.pureHash, mod.wireHash);
	const samples = [
		'',
		'https://example.com/a?b=1&c=2',
		'https://example.com/caf\u00e9',
		'https://example.com/\u2603/\u4e2d\u6587',
		'https://example.com/\ud83d\ude80',
		'https://example.com/\ud800bad',
		'https://example.com/\udc00bad',
	];
	for (const s of samples) {
		assert.equal(mod.pureHash(s), refFnv1a64(s), `hash mismatch for ${s}`);
	}
});

test('edgeBundleWire loads brotliDec.wasm lazily, shares state on Symbol.for, and prefers /runtime/', async () => {
	const seenUrls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		seenUrls.push(String(input));
		return {
			ok: false,
			status: 404,
			arrayBuffer: async () => new ArrayBuffer(0),
		};
	};
	try {
		const mod = await import(
			`${pathToFileURL(bundlePath).href}?lazy=${Date.now()}`
		);
		// Importing edgeBundleWire must not trigger eager fetch of brotliDec.wasm.
		assert.equal(seenUrls.length, 0);

		mod.resetBrotliDecWasmForTest();
		const sharedKey = Symbol.for('stomp.brotliDecWasm');
		assert.ok(globalThis[sharedKey]);
		assert.equal(globalThis[sharedKey].exports, null);

		// Calling applyCompressionFlags with brotliDecoderPreference='wasm' triggers lazy init.
		mod.setBrotliDecoderPreferenceForTest('wasm');
		const flags = mod.applyCompressionFlags(PB_FLAG_CSS(), true, true);
		assert.equal(flags & mod.PB_FLAG.BROTLI, 0);
		assert.equal(flags & mod.PB_FLAG.GZIP, mod.PB_FLAG.GZIP);

		// Wait briefly for the async candidate probes to finish.
		await new Promise((r) => setTimeout(r, 20));
		const runtimeIdx = seenUrls.findIndex((u) =>
			u.endsWith('/runtime/brotliDec.wasm'),
		);
		const stompIdx = seenUrls.findIndex((u) =>
			u.endsWith('/stomp/brotliDec.wasm'),
		);
		if (runtimeIdx !== -1 && stompIdx !== -1) {
			assert.ok(
				runtimeIdx < stompIdx,
				`expected /runtime/ before /stomp/: ${seenUrls.join(', ')}`,
			);
		}
	} finally {
		globalThis.fetch = origFetch;
	}
});

function PB_FLAG_CSS() {
	return 1 << 1;
}

test('SwEdgeBundleManager preserves non-HTML content-type and forces utf-8 HTML only for DOM_SNAPSHOT', async () => {
	const {
		SwEdgeBundleManager,
		decodePageBundleRequest,
		encodePageBundleFrame,
		encodeTrailerPayload,
		PB_ENCODING_RAW,
		PB_ENTRY_TYPE,
	} = await import(pathToFileURL(bundlePath).href);

	const pdfBytes = new Uint8Array([
		0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37,
	]);
	const swPdf = new SwEdgeBundleManager({
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			const frames = concat([
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: 1n,
						finalUrl: 'https://docs.test/file.pdf',
						contentType: 'application/pdf',
						headers: [['content-type', 'application/pdf']],
						payload: pdfBytes,
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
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
		},
	});
	const pdfNav = await swPdf.fetchNavigation({
		url: new URL('https://docs.test/file.pdf'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(pdfNav);
	await pdfNav.background;
	assert.equal(pdfNav.response.headers.get('content-type'), 'application/pdf');
	assert.deepEqual(
		new Uint8Array(await pdfNav.response.arrayBuffer()),
		pdfBytes,
	);

	// Legacy charset HTML navigation preserves its declared charset.
	const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
	const swLatin = new SwEdgeBundleManager({
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			const frames = concat([
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: 2n,
						finalUrl: 'https://legacy.test/',
						contentType: 'text/html; charset=iso-8859-1',
						headers: [['content-type', 'text/html; charset=iso-8859-1']],
						payload: latin1Bytes,
					},
					req.responseKey,
				),
			]);
			return new Response(frames, { status: 200 });
		},
	});
	const latinNav = await swLatin.fetchNavigation({
		url: new URL('https://legacy.test/'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: false,
	});
	assert.ok(latinNav);
	await latinNav.background;
	assert.equal(
		latinNav.response.headers.get('content-type'),
		'text/html; charset=iso-8859-1',
	);
	assert.deepEqual(
		new Uint8Array(await latinNav.response.arrayBuffer()),
		latin1Bytes,
	);
});

test('SwEdgeBundleManager isolates partitionKey/withCookies, bypasses cacheManifest, caps redirectHtml, and avoids byte double-counting', async () => {
	const {
		SwEdgeBundleManager,
		decodePageBundleRequest,
		encodePageBundleFrame,
		encodeTrailerPayload,
		PB_ENCODING_RAW,
		PB_ENTRY_TYPE,
		pureHash,
	} = await import(pathToFileURL(bundlePath).href);

	const sharedPayload = new TextEncoder().encode('body{color:red}'.repeat(10));
	let lastCacheHashes = null;

	const sw = new SwEdgeBundleManager({
		maxEntries: 2,
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			lastCacheHashes = req.cacheHashes;
			const frames = concat([
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: pureHash(req.url),
						finalUrl: req.url,
						contentType: 'text/html',
						payload: new TextEncoder().encode('<html></html>'),
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.CSS,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: pureHash('https://iso.test/final.css'),
						finalUrl: 'https://iso.test/final.css',
						contentType: 'text/css',
						headers: [['x-stomp-request-url', 'https://iso.test/redir.css']],
						payload: sharedPayload,
					},
					req.responseKey,
				),
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: encodeTrailerPayload({
							totalEntries: 2,
							edgeElapsedMs: 1,
							skippedCached: 0,
						}),
					},
					req.responseKey,
				),
			]);
			return new Response(frames, { status: 200 });
		},
	});

	sw.recordCachedUrl('https://iso.test/cached.js');
	const nav = await sw.fetchNavigation({
		url: new URL('https://iso.test/'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
		cookieContext: {},
		allowCookies: true,
		partitionKey: 'https://top.test',
		bypassCacheManifest: true,
	});
	assert.ok(nav);
	await nav.background;

	// bypassCacheManifest skips sending cached hashes.
	assert.equal(lastCacheHashes.length, 0);

	// Shared redirected payload is counted ONCE, not twice.
	assert.equal(sw.subresourceCacheSize, 2);
	assert.equal(sw.subresourceCacheBytes, sharedPayload.byteLength);

	// Isolation: wrong withCookies or wrong partitionKey misses.
	assert.equal(
		await sw.matchSubresource('https://iso.test/final.css', 'GET', {
			partitionKey: 'https://top.test',
			withCookies: false,
		}),
		null,
	);
	assert.equal(
		await sw.matchSubresource('https://iso.test/final.css', 'GET', {
			partitionKey: 'https://other.test',
			withCookies: true,
		}),
		null,
	);
	assert.ok(
		await sw.matchSubresource('https://iso.test/final.css', 'GET', {
			partitionKey: 'https://top.test',
			withCookies: true,
		}),
	);
	assert.ok(
		await sw.matchSubresource('https://iso.test/redir.css', 'GET', {
			partitionKey: 'https://top.test',
			withCookies: true,
		}),
	);

	// Storing two more entries evicts both final.css and redir.css from cacheManifest cleanly.
	const sw2 = new SwEdgeBundleManager({
		fetchImpl: async (_endpoint, init) => {
			const req = decodePageBundleRequest(new Uint8Array(init.body));
			const dest = `${req.url}/dest`;
			return new Response(
				encodePageBundleFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						encoding: PB_ENCODING_RAW,
						status: 200,
						urlHash: pureHash(dest),
						finalUrl: dest,
						contentType: 'text/html',
						payload: new TextEncoder().encode(dest),
					},
					req.responseKey,
				),
				{ status: 200 },
			);
		},
	});
	// Cap redirectHtml at 16 entries.
	for (let i = 0; i < 20; i++) {
		const r = await sw2.fetchNavigation({
			url: new URL(`https://redir.test/p${i}`),
			method: 'GET',
			requestHeaders: new Headers(),
			cookies: { get: async () => ({ header: () => '' }), set: async () => {} },
			cookieContext: {},
			allowCookies: false,
		});
		assert.ok(r?.redirected);
		await r.background;
	}
	assert.equal(sw2.takeRedirectHtml('https://redir.test/p0/dest'), null);
	assert.equal(sw2.takeRedirectHtml('https://redir.test/p3/dest'), null);
	assert.ok(sw2.takeRedirectHtml('https://redir.test/p19/dest'));
});
