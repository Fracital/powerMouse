import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { createShadowFrame, EdgeBundleClient } from '../../dist/vdom.mjs';

let swTempDir;
let Cookies;
let forScript;
let SwEdgeBundleManager;
let getPublicSuffix;
let ClientCacheManifest;
let decodePageBundleStream;
let deriveResponseKey;
let encodePageBundleRequest;
let fnv1a64UrlHash;
let PB_ALT_ENDPOINT;
let PB_DEFAULT_ENDPOINT;
let PB_ENCODING_RAW;
let PB_ENTRY_TYPE;
let PB_FLAG;
let PB_KEY_LEN;
let PB_RESP_XOR_MASK;
let PB_WIRE_VERSION;
let PB_WISP_EXT_TYPE;
let PB_WISP_STREAM_TYPE;
let xorMaskInPlace;

before(async () => {
	swTempDir = mkdtempSync(join(tmpdir(), 'stomp-sw-edge-bundle-'));
	const outFile = join(swTempDir, 'swEdgeBundle.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export {
					ClientCacheManifest,
					decodePageBundleStream,
					deriveResponseKey,
					encodePageBundleRequest,
					fnv1a64UrlHash,
					PB_ALT_ENDPOINT,
					PB_DEFAULT_ENDPOINT,
					PB_ENCODING_RAW,
					PB_ENTRY_TYPE,
					PB_FLAG,
					PB_KEY_LEN,
					PB_RESP_XOR_MASK,
					PB_WIRE_VERSION,
					PB_WISP_EXT_TYPE,
					PB_WISP_STREAM_TYPE,
					xorMaskInPlace,
				} from './src/edgeBundleWire.ts';
				export { default as Cookies, forScript } from './src/server/Cookies.ts';
				export { SwEdgeBundleManager } from './src/server/edgeBundle.ts';
				export { getPublicSuffix } from './src/suffix.ts';
			`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	Cookies = mod.Cookies;
	forScript = mod.forScript;
	SwEdgeBundleManager = mod.SwEdgeBundleManager;
	getPublicSuffix = mod.getPublicSuffix;
	ClientCacheManifest = mod.ClientCacheManifest;
	decodePageBundleStream = mod.decodePageBundleStream;
	deriveResponseKey = mod.deriveResponseKey;
	encodePageBundleRequest = mod.encodePageBundleRequest;
	fnv1a64UrlHash = mod.fnv1a64UrlHash;
	PB_ALT_ENDPOINT = mod.PB_ALT_ENDPOINT;
	PB_DEFAULT_ENDPOINT = mod.PB_DEFAULT_ENDPOINT;
	PB_ENCODING_RAW = mod.PB_ENCODING_RAW;
	PB_ENTRY_TYPE = mod.PB_ENTRY_TYPE;
	PB_FLAG = mod.PB_FLAG;
	PB_KEY_LEN = mod.PB_KEY_LEN;
	PB_RESP_XOR_MASK = mod.PB_RESP_XOR_MASK;
	PB_WIRE_VERSION = mod.PB_WIRE_VERSION;
	PB_WISP_EXT_TYPE = mod.PB_WISP_EXT_TYPE;
	PB_WISP_STREAM_TYPE = mod.PB_WISP_STREAM_TYPE;
	xorMaskInPlace = mod.xorMaskInPlace;
});

after(() => {
	if (swTempDir) {
		rmSync(swTempDir, { recursive: true, force: true });
	}
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const parityProbeBin = resolve(
	repoRoot,
	'rust/stomp-edge/target/debug/examples/parity_probe',
);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Helper to build a length-prefixed, XOR-masked response frame in JS for unit tests. */
function makeResponseFrame(entry, responseKey) {
	const urlBytes = textEncoder.encode(entry.finalUrl ?? '');
	const ctBytes = textEncoder.encode(entry.contentType ?? '');
	const hdrs = entry.headers ?? [];
	const encodedHdrs = hdrs.map(([k, v]) => [
		textEncoder.encode(k),
		textEncoder.encode(v),
	]);
	let hdrLen = 0;
	for (const [k, v] of encodedHdrs) {
		hdrLen += 4 + k.length + v.length;
	}
	const payload = entry.payload ?? new Uint8Array(0);
	const rawLen =
		1 +
		1 +
		2 +
		8 +
		2 +
		urlBytes.length +
		2 +
		ctBytes.length +
		2 +
		hdrLen +
		4 +
		payload.length;
	const raw = new Uint8Array(rawLen);
	const view = new DataView(raw.buffer);
	let pos = 0;
	view.setUint8(pos++, entry.entryType);
	view.setUint8(pos++, entry.encoding ?? PB_ENCODING_RAW);
	view.setUint16(pos, entry.status ?? 200, true);
	pos += 2;
	view.setBigUint64(pos, entry.urlHash ?? 0n, true);
	pos += 8;
	view.setUint16(pos, urlBytes.length, true);
	pos += 2;
	raw.set(urlBytes, pos);
	pos += urlBytes.length;
	view.setUint16(pos, ctBytes.length, true);
	pos += 2;
	raw.set(ctBytes, pos);
	pos += ctBytes.length;
	view.setUint16(pos, encodedHdrs.length, true);
	pos += 2;
	for (const [k, v] of encodedHdrs) {
		view.setUint16(pos, k.length, true);
		pos += 2;
		raw.set(k, pos);
		pos += k.length;
		view.setUint16(pos, v.length, true);
		pos += 2;
		raw.set(v, pos);
		pos += v.length;
	}
	view.setUint32(pos, payload.length, true);
	pos += 4;
	raw.set(payload, pos);

	xorMaskInPlace(raw, responseKey);

	const out = new Uint8Array(4 + raw.length);
	new DataView(out.buffer).setUint32(0, raw.length, true);
	out.set(raw, 4);
	return out;
}

function makeTrailerPayload(totalEntries, edgeElapsedMs, skippedCached) {
	const buf = new Uint8Array(8);
	const view = new DataView(buf.buffer);
	view.setUint16(0, totalEntries, true);
	view.setUint32(2, edgeElapsedMs, true);
	view.setUint16(6, skippedCached, true);
	return buf;
}

function concatBytes(chunks) {
	const total = chunks.reduce((s, c) => s + c.byteLength, 0);
	const out = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}

test('EdgeBundleClient: FNV-1a 64-bit known vectors and UTF-8 URLs', () => {
	assert.equal(fnv1a64UrlHash(''), 0xcbf29ce484222325n);
	assert.equal(fnv1a64UrlHash('foobar'), 0x85944171f73967e8n);
	assert.notEqual(
		fnv1a64UrlHash('https://example.com/a.js'),
		fnv1a64UrlHash('https://example.com/b.js'),
	);
});

test('EdgeBundleClient: XOR masking/unmasking and request wire format', () => {
	const key = new Uint8Array([
		0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc,
		0xdd, 0xee, 0xff, 0x01,
	]);
	const cacheHash = fnv1a64UrlHash('https://example.com/cached.css');
	const encoded = encodePageBundleRequest({
		key,
		url: 'https://example.com/index.html',
		method: 'POST',
		flags: PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.SCOPE_CSS,
		headers: [
			['Accept', 'text/html'],
			['X-Test', '123'],
		],
		cacheHashes: [cacheHash],
		body: 'payload-data',
	});

	assert.deepEqual(encoded.bytes.subarray(0, PB_KEY_LEN), key);
	const expectedRespKey = deriveResponseKey(key);
	for (let i = 0; i < PB_KEY_LEN; i++) {
		assert.equal(expectedRespKey[i], key[i] ^ PB_RESP_XOR_MASK);
	}
	assert.deepEqual(encoded.responseKey, expectedRespKey);

	// URL must not appear in plaintext in the masked wire bytes.
	const asLatin1 = Buffer.from(encoded.bytes).toString('latin1');
	assert.equal(asLatin1.includes('example.com'), false);

	// Unmask and verify exact little-endian layout.
	const payload = encoded.bytes.slice(PB_KEY_LEN);
	xorMaskInPlace(payload, key);
	const view = new DataView(payload.buffer);
	let pos = 0;
	assert.equal(view.getUint8(pos++), PB_WIRE_VERSION);
	assert.equal(
		view.getUint8(pos++),
		PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.SCOPE_CSS,
	);
	const urlLen = view.getUint16(pos, true);
	pos += 2;
	assert.equal(
		textDecoder.decode(payload.subarray(pos, pos + urlLen)),
		'https://example.com/index.html',
	);
	pos += urlLen;
	const methodLen = view.getUint16(pos, true);
	pos += 2;
	assert.equal(
		textDecoder.decode(payload.subarray(pos, pos + methodLen)),
		'POST',
	);
	pos += methodLen;
	const hdrCount = view.getUint16(pos, true);
	pos += 2;
	assert.equal(hdrCount, 2);
	for (let i = 0; i < hdrCount; i++) {
		const kl = view.getUint16(pos, true);
		pos += 2 + kl;
		const vl = view.getUint16(pos, true);
		pos += 2 + vl;
	}
	const hashCount = view.getUint16(pos, true);
	pos += 2;
	assert.equal(hashCount, 1);
	assert.equal(view.getBigUint64(pos, true), cacheHash);
	pos += 8;
	const bodyLen = view.getUint32(pos, true);
	pos += 4;
	assert.equal(
		textDecoder.decode(payload.subarray(pos, pos + bodyLen)),
		'payload-data',
	);
	assert.equal(pos + bodyLen, payload.byteLength);
});

test('EdgeBundleClient: ClientCacheManifest LRU eviction at 2048 cap', () => {
	const manifest = new ClientCacheManifest(3);
	const h1 = manifest.add('https://example.com/1.js');
	const h2 = manifest.add('https://example.com/2.js');
	const h3 = manifest.add('https://example.com/3.js');
	assert.equal(manifest.size, 3);

	// Touch h1 so h2 becomes least recently used.
	assert.equal(manifest.touch(h1), true);
	const h4 = manifest.add('https://example.com/4.js');
	assert.equal(manifest.size, 3);
	assert.equal(manifest.has(h2), false);
	assert.equal(manifest.has(h1), true);
	assert.equal(manifest.has(h3), true);
	assert.equal(manifest.has(h4), true);

	// Default capacity is 2048.
	const defaultManifest = new ClientCacheManifest();
	assert.equal(defaultManifest.maxEntries, 2048);
});

test('EdgeBundleClient: streaming decode handles arbitrary chunk splits and populates preloaded cache', async () => {
	const key = new Uint8Array(16).fill(0x33);
	const respKey = deriveResponseKey(key);

	const htmlFrame = makeResponseFrame(
		{
			entryType: PB_ENTRY_TYPE.HTML,
			status: 200,
			urlHash: fnv1a64UrlHash('https://site.test/'),
			finalUrl: 'https://site.test/',
			contentType: 'text/html',
			headers: [['Content-Type', 'text/html']],
			payload: textEncoder.encode('<html><body>Hi</body></html>'),
		},
		respKey,
	);
	const cssFrame = makeResponseFrame(
		{
			entryType: PB_ENTRY_TYPE.CSS,
			status: 200,
			urlHash: fnv1a64UrlHash('https://site.test/a.css'),
			finalUrl: 'https://site.test/a.css',
			contentType: 'text/css',
			payload: textEncoder.encode('body{color:blue}'),
		},
		respKey,
	);
	const ackFrame = makeResponseFrame(
		{
			entryType: PB_ENTRY_TYPE.CACHE_HIT_ACK,
			status: 304,
			urlHash: fnv1a64UrlHash('https://site.test/cached.js'),
			finalUrl: 'https://site.test/cached.js',
		},
		respKey,
	);
	const trailerFrame = makeResponseFrame(
		{
			entryType: PB_ENTRY_TYPE.TRAILER,
			status: 200,
			urlHash: 0n,
			payload: makeTrailerPayload(3, 42, 1),
		},
		respKey,
	);

	const fullStream = concatBytes([htmlFrame, cssFrame, ackFrame, trailerFrame]);

	// Feed 7-byte fragmented chunks through a ReadableStream.
	const fragmented = new ReadableStream({
		start(controller) {
			for (let i = 0; i < fullStream.byteLength; i += 7) {
				controller.enqueue(fullStream.subarray(i, i + 7));
			}
			controller.close();
		},
	});

	const preloaded = new Map();
	let seenEndpoint = null;
	const client = new EdgeBundleClient({
		preloadedCache: preloaded,
		fetchImpl: async (url, init) => {
			seenEndpoint = String(url);
			assert.equal(init.method, 'POST');
			return new Response(fragmented, { status: 200 });
		},
	});

	client.cacheManifest.add('https://site.test/cached.js');
	const arrivedOrder = [];
	const result = await client.fetchBundle(
		{ url: 'https://site.test/', key },
		(entry) => {
			arrivedOrder.push(entry.entryType);
		},
	);

	assert.equal(seenEndpoint, PB_DEFAULT_ENDPOINT);
	assert.deepEqual(arrivedOrder, [
		PB_ENTRY_TYPE.HTML,
		PB_ENTRY_TYPE.CSS,
		PB_ENTRY_TYPE.CACHE_HIT_ACK,
		PB_ENTRY_TYPE.TRAILER,
	]);
	assert.equal(
		textDecoder.decode(result.htmlEntry.payload),
		'<html><body>Hi</body></html>',
	);
	assert.deepEqual(result.trailer, {
		totalEntries: 3,
		edgeElapsedMs: 42,
		skippedCached: 1,
	});
	assert.equal(preloaded.has('https://site.test/a.css'), true);
	assert.equal(client.cacheManifest.has('https://site.test/a.css'), true);

	// Also verify Wisp 0x05 / 0xE7 transport hook and `/stomp/pb` alt endpoint constant.
	assert.equal(PB_ALT_ENDPOINT, '/stomp/pb');
	let wispOpts = null;
	const wispClient = new EdgeBundleClient({
		wispTransport: {
			openPageBundleStream(_reqBytes, opts) {
				wispOpts = opts;
				return fullStream;
			},
		},
	});
	const wispRes = await wispClient.fetchBundle({
		url: 'https://site.test/',
		key,
	});
	assert.equal(wispOpts.streamType, PB_WISP_STREAM_TYPE);
	assert.equal(wispOpts.extType, PB_WISP_EXT_TYPE);
	assert.equal(wispRes.trailer.totalEntries, 3);
});

test(
	'EdgeBundleClient <-> Rust stomp_edge: bit-exact FNV-1a parity & full binary round-trip',
	{
		skip:
			!existsSync(parityProbeBin) &&
			`Compiled Rust parity probe not found at ${parityProbeBin}`,
	},
	async () => {
	assert.equal(
		existsSync(parityProbeBin),
		true,
		`Expected compiled Rust parity probe at ${parityProbeBin}`,
	);

	// 1. Verify bit-exact FNV-1a 64-bit parity across diverse URLs.
	const testUrls = [
		'',
		'foobar',
		'https://edge.test/app',
		'https://edge.test/style.css',
		'https://edge.test/cached.js',
		'https://edge.test/bundle.js',
		'https://edge.test/fav.png',
		'https://edge.test/inter.woff2',
		'https://example.com/path/with/utf8/café?q=1&b=2#frag',
	];
	const rustHashOut = execFileSync(parityProbeBin, ['--hashes'], {
		input: `${testUrls.join('\n')}\n`,
		encoding: 'utf8',
	})
		.trim()
		.split('\n');
	assert.equal(rustHashOut.length, testUrls.length);
	for (let i = 0; i < testUrls.length; i++) {
		assert.equal(
			fnv1a64UrlHash(testUrls[i]).toString(),
			rustHashOut[i],
			`FNV-1a mismatch for ${testUrls[i]}`,
		);
	}

	// 2. Encode Page Bundle v1 request in TypeScript -> process in Rust -> decode stream in TypeScript.
	const cachedUrl = 'https://edge.test/cached.js';
	const encoded = encodePageBundleRequest({
		url: 'https://edge.test/app',
		method: 'GET',
		flags: PB_FLAG.JS | PB_FLAG.CSS | PB_FLAG.FONTS | PB_FLAG.ICONS,
		headers: [['Accept', 'text/html']],
		cacheHashes: [fnv1a64UrlHash(cachedUrl)],
	});

	const rustResponseBytes = execFileSync(parityProbeBin, [], {
		input: Buffer.from(encoded.bytes),
	});

	const seenTypes = [];
	const decoded = await decodePageBundleStream(
		new Uint8Array(rustResponseBytes),
		encoded.responseKey,
		(entry) => {
			seenTypes.push(entry.entryType);
		},
	);

	// HTML must arrive first, trailer last.
	assert.equal(seenTypes[0], PB_ENTRY_TYPE.HTML);
	assert.equal(seenTypes[seenTypes.length - 1], PB_ENTRY_TYPE.TRAILER);
	assert.ok(
		textDecoder.decode(decoded.htmlEntry.payload).includes('Edge 1-RTT'),
	);

	// Verify CacheHitAck for cachedUrl and full subresource set (CSS, JS, Icon, nested Font).
	const ack = decoded.entries.find(
		(e) => e.entryType === PB_ENTRY_TYPE.CACHE_HIT_ACK,
	);
	assert.ok(ack, 'Expected CacheHitAck entry from Rust');
	assert.equal(ack.finalUrl, cachedUrl);
	assert.equal(ack.urlHash, fnv1a64UrlHash(cachedUrl));

	assert.ok(
		decoded.entries.some(
			(e) =>
				e.entryType === PB_ENTRY_TYPE.CSS &&
				e.finalUrl === 'https://edge.test/style.css',
		),
	);
	assert.ok(
		decoded.entries.some(
			(e) =>
				e.entryType === PB_ENTRY_TYPE.JS &&
				e.finalUrl === 'https://edge.test/bundle.js',
		),
	);
	assert.ok(
		decoded.entries.some(
			(e) =>
				e.entryType === PB_ENTRY_TYPE.ICON &&
				e.finalUrl === 'https://edge.test/fav.png',
		),
	);
	assert.ok(
		decoded.entries.some(
			(e) =>
				e.entryType === PB_ENTRY_TYPE.FONT &&
				e.finalUrl === 'https://edge.test/inter.woff2',
		),
	);

	assert.equal(decoded.trailer.totalEntries, 6);
	assert.equal(decoded.trailer.skippedCached, 1);
});

/** Minimal in-memory JarDB implementing the subset used by Cookies.ts. */
function makeMemoryJarDB() {
	const map = new Map();
	return {
		async getAll(_store) {
			return Array.from(map.values());
		},
		async getAllFromIndex(_store, index, key) {
			const out = [];
			for (const rec of map.values()) {
				if (rec[index] === key) out.push(rec);
			}
			return out;
		},
		async get(_store, id) {
			return map.get(id);
		},
		async put(_store, rec) {
			map.set(rec.id, rec);
		},
		async delete(_store, id) {
			map.delete(id);
		},
		async clear(_store) {
			map.clear();
		},
	};
}

/** Decode an encoded Page Bundle v1 request buffer back into its fields. */
function decodeRequestForTest(buf) {
	const key = buf.subarray(0, PB_KEY_LEN);
	const payload = buf.slice(PB_KEY_LEN);
	xorMaskInPlace(payload, key);
	const view = new DataView(payload.buffer);
	let pos = 0;
	const version = view.getUint8(pos++);
	const flags = view.getUint8(pos++);
	const urlLen = view.getUint16(pos, true);
	pos += 2;
	const url = textDecoder.decode(payload.subarray(pos, pos + urlLen));
	pos += urlLen;
	const methodLen = view.getUint16(pos, true);
	pos += 2;
	const method = textDecoder.decode(payload.subarray(pos, pos + methodLen));
	pos += methodLen;
	const hdrCount = view.getUint16(pos, true);
	pos += 2;
	const headers = [];
	for (let i = 0; i < hdrCount; i++) {
		const kl = view.getUint16(pos, true);
		pos += 2;
		const k = textDecoder.decode(payload.subarray(pos, pos + kl));
		pos += kl;
		const vl = view.getUint16(pos, true);
		pos += 2;
		const v = textDecoder.decode(payload.subarray(pos, pos + vl));
		pos += vl;
		headers.push([k, v]);
	}
	const hashCount = view.getUint16(pos, true);
	pos += 2;
	const cacheHashes = [];
	for (let i = 0; i < hashCount; i++) {
		cacheHashes.push(view.getBigUint64(pos, true));
		pos += 8;
	}
	return { key, version, flags, url, method, headers, cacheHashes };
}

test('SW SwEdgeBundleManager: 1-RTT /_pb hit, 0ms subresource serving, and attacker-safe Set-Cookie scoping', async () => {
	const cookies = new Cookies(makeMemoryJarDB(), getPublicSuffix);
	await cookies.set(
		'__Host-auth=secret42; Path=/; Secure; HttpOnly',
		'https://discord.com/login',
		'http',
	);

	let pbCalls = 0;
	let seenDecodedReq = null;
	const manager = new SwEdgeBundleManager({
		publicSuffix: getPublicSuffix,
		fetchImpl: async (_url, init) => {
			pbCalls += 1;
			seenDecodedReq = decodeRequestForTest(new Uint8Array(init.body));
			const respKey = deriveResponseKey(seenDecodedReq.key);

			const htmlFrame = makeResponseFrame(
				{
					entryType: PB_ENTRY_TYPE.HTML,
					status: 200,
					urlHash: fnv1a64UrlHash('https://discord.com/login'),
					finalUrl: 'https://discord.com/login',
					contentType: 'text/html; charset=utf-8',
					headers: [
						['Content-Type', 'text/html; charset=utf-8'],
						['Set-Cookie', '__Host-sid=newsession; Path=/; Secure; HttpOnly'],
						['Set-Cookie', 'theme=dark; Path=/'],
					],
					payload: textEncoder.encode(
						'<html><body>Discord Login</body></html>',
					),
				},
				respKey,
			);
			const jsFrame = makeResponseFrame(
				{
					entryType: PB_ENTRY_TYPE.JS,
					status: 200,
					urlHash: fnv1a64UrlHash('https://cdn.discord.com/assets/app.js'),
					finalUrl: 'https://cdn.discord.com/assets/app.js',
					contentType: 'application/javascript',
					headers: [
						['Set-Cookie', 'cdn_ok=1; Domain=discord.com; Path=/; Secure'],
					],
					payload: textEncoder.encode('window.__boot = true;'),
				},
				respKey,
			);
			const evilCrossOriginFrame = makeResponseFrame(
				{
					entryType: PB_ENTRY_TYPE.JS,
					status: 200,
					urlHash: fnv1a64UrlHash('https://evil.example/tracker.js'),
					finalUrl: 'https://evil.example/tracker.js',
					contentType: 'application/javascript',
					headers: [
						// Attacker tries to set a cookie on discord.com + a Lax cookie cross-site + invalid __Host-
						['Set-Cookie', 'hijack=pwned; Domain=discord.com; Path=/; Secure'],
						['Set-Cookie', 'cross_lax=1; Path=/; SameSite=Lax'],
						['Set-Cookie', '__Host-bad=1; Path=/'],
					],
					payload: textEncoder.encode('/* evil */'),
				},
				respKey,
			);
			const trailerFrame = makeResponseFrame(
				{
					entryType: PB_ENTRY_TYPE.TRAILER,
					status: 200,
					urlHash: 0n,
					payload: makeTrailerPayload(3, 12, 0),
				},
				respKey,
			);
			return new Response(
				concatBytes([htmlFrame, jsFrame, evilCrossOriginFrame, trailerFrame]),
				{ status: 200 },
			);
		},
	});

	manager.recordCachedUrl('https://discord.com/assets/already-cached.css');

	const nav = await manager.fetchNavigation({
		url: new URL('https://discord.com/login'),
		method: 'GET',
		requestHeaders: new Headers({ Accept: 'text/html' }),
		cookies,
		cookieContext: { site: 'same-origin', navigation: true, method: 'GET' },
		allowCookies: true,
	});
	assert.ok(nav, 'Expected /_pb hit');
	assert.equal(pbCalls, 1);
	assert.equal(nav.redirected, false);
	assert.equal(
		await nav.response.text(),
		'<html><body>Discord Login</body></html>',
	);

	// Wait for background subresource frames to finish hydrating.
	await nav.background;

	// Verify outgoing encrypted /_pb request carried Cookie header and cached URL hash.
	const cookieHdr = seenDecodedReq.headers.find(
		([k]) => k.toLowerCase() === 'cookie',
	);
	assert.ok(cookieHdr && cookieHdr[1].includes('__Host-auth=secret42'));
	assert.ok(
		seenDecodedReq.cacheHashes.includes(
			fnv1a64UrlHash('https://discord.com/assets/already-cached.css'),
		),
	);

	// Subresource is served in ~0ms from pre-populated SW cache with zero extra network calls.
	const subRes = await manager.matchSubresource(
		'https://cdn.discord.com/assets/app.js',
	);
	assert.ok(subRes, 'Expected 0ms local subresource hit');
	assert.equal(await subRes.text(), 'window.__boot = true;');
	assert.equal(pbCalls, 1);

	// Verify attacker-safe Set-Cookie scoping on discord.com:
	// - __Host-sid (HttpOnly), theme, and cdn_ok ARE present
	// - evil.example's hijack=pwned was REJECTED
	const discordHttpCookies = await cookies.get('https://discord.com/login', {
		site: 'same-origin',
		navigation: true,
		method: 'GET',
	});
	const discordNames = discordHttpCookies.map((c) => `${c.name}=${c.value}`);
	assert.ok(discordNames.includes('__Host-sid=newsession'));
	assert.ok(discordNames.includes('theme=dark'));
	assert.ok(discordNames.includes('cdn_ok=1'));
	assert.equal(
		discordNames.some((s) => s.startsWith('hijack=')),
		false,
		'Cross-origin subresource must NEVER set cookie for top origin',
	);
	// HttpOnly cookie is hidden from document.cookie (forScript)
	const discordScriptNames = forScript(discordHttpCookies).map((c) => c.name);
	assert.equal(discordScriptNames.includes('__Host-sid'), false);
	assert.equal(discordScriptNames.includes('theme'), true);

	// Verify evil.example's cross-site SameSite=Lax and non-Secure __Host- cookies were rejected
	const evilCookies = await cookies.get('https://evil.example/tracker.js', {
		site: 'cross-site',
		navigation: false,
		method: 'GET',
		partitionKey: 'discord.com',
	});
	assert.equal(evilCookies.length, 0);
});

test('SW SwEdgeBundleManager: graceful 404 fallback and negative backoff', async () => {
	const cookies = new Cookies(makeMemoryJarDB(), getPublicSuffix);
	let pbCalls = 0;
	const manager = new SwEdgeBundleManager({
		backoffMs: 60_000,
		publicSuffix: getPublicSuffix,
		fetchImpl: async () => {
			pbCalls += 1;
			return new Response('Not Found', { status: 404 });
		},
	});

	const first = await manager.fetchNavigation({
		url: new URL('https://example.com/'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies,
		cookieContext: { site: 'same-origin', navigation: true, method: 'GET' },
		allowCookies: true,
	});
	assert.equal(first, null);
	assert.equal(pbCalls, 1);
	assert.equal(manager.isBackedOff(), true);

	// Second call during backoff returns null immediately without hitting network.
	const second = await manager.fetchNavigation({
		url: new URL('https://example.com/page2'),
		method: 'GET',
		requestHeaders: new Headers(),
		cookies,
		cookieContext: { site: 'same-origin', navigation: true, method: 'GET' },
		allowCookies: true,
	});
	assert.equal(second, null);
	assert.equal(pbCalls, 1);
});

test('Worker mode ShadowFrame: bidirectional Cookie/Set-Cookie handoff before scripts run + 404 fallback', async () => {
	const cookies = new Cookies(makeMemoryJarDB(), getPublicSuffix);
	await cookies.set(
		'__Host-token=worker_secret; Path=/; Secure; HttpOnly',
		'https://discord.com/login',
		'http',
	);

	let seenReqCookie = '';
	const seenSetCookieCalls = [];

	const makeMinimalHostDoc = () => {
		const makeStyle = () => {
			const map = new Map();
			return {
				setProperty(k, v) {
					map.set(k, String(v));
				},
				removeProperty(k) {
					map.delete(k);
				},
				getPropertyValue(k) {
					return map.get(k) ?? '';
				},
				get cssText() {
					return Array.from(map.entries())
						.map(([k, v]) => `${k}: ${v}`)
						.join('; ');
				},
				set cssText(_v) {
					map.clear();
				},
			};
		};
		const makeEl = (tag) => {
			const el = {
				tagName: tag.toUpperCase(),
				children: [],
				childNodes: [],
				attributes: new Map(),
				style: makeStyle(),
				textContent: '',
				get firstChild() {
					return this.childNodes[0] ?? null;
				},
				setAttribute(k, v) {
					this.attributes.set(k, String(v));
				},
				getAttribute(k) {
					return this.attributes.get(k) ?? null;
				},
				removeAttribute(k) {
					this.attributes.delete(k);
				},
				appendChild(child) {
					this.children.push(child);
					this.childNodes.push(child);
					child.parentNode = this;
					return child;
				},
				insertBefore(child, ref) {
					const idx = ref ? this.childNodes.indexOf(ref) : -1;
					if (idx === -1) {
						this.children.push(child);
						this.childNodes.push(child);
					} else {
						this.children.splice(idx, 0, child);
						this.childNodes.splice(idx, 0, child);
					}
					child.parentNode = this;
					return child;
				},
				removeChild(child) {
					const i = this.children.indexOf(child);
					if (i !== -1) this.children.splice(i, 1);
					const j = this.childNodes.indexOf(child);
					if (j !== -1) this.childNodes.splice(j, 1);
					return child;
				},
				addEventListener() {},
				removeEventListener() {},
				attachShadow() {
					return makeEl('#shadow-root');
				},
			};
			return el;
		};
		return {
			createElement: (tag) => makeEl(tag),
			createElementNS: (_ns, tag) => makeEl(tag),
			createTextNode: (text) => ({ nodeType: 3, textContent: text }),
			createComment: (text) => ({ nodeType: 8, textContent: text }),
			addEventListener() {},
			removeEventListener() {},
			hidden: false,
		};
	};

	const hostDoc = makeMinimalHostDoc();
	const container = hostDoc.createElement('div');
	const frame = createShadowFrame(container, {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: {
			enabled: true,
			endpoint: '/_pb',
			fetchImpl: async (_url, init) => {
				const decoded = decodeRequestForTest(new Uint8Array(init.body));
				const ck = decoded.headers.find(([k]) => k.toLowerCase() === 'cookie');
				seenReqCookie = ck ? ck[1] : '';
				const respKey = deriveResponseKey(decoded.key);
				const htmlFrame = makeResponseFrame(
					{
						entryType: PB_ENTRY_TYPE.HTML,
						status: 200,
						urlHash: fnv1a64UrlHash('https://discord.com/login'),
						finalUrl: 'https://discord.com/login',
						contentType: 'text/html',
						headers: [
							['Set-Cookie', '__Host-http=hidden; Path=/; Secure; HttpOnly'],
							['Set-Cookie', 'locale=en-US; Path=/; Secure'],
						],
						payload: textEncoder.encode(
							'<!doctype html><html><body><script>window.__seenCookie = document.cookie;</script></body></html>',
						),
					},
					respKey,
				);
				const subFrame = makeResponseFrame(
					{
						entryType: PB_ENTRY_TYPE.JS,
						status: 200,
						urlHash: fnv1a64UrlHash('https://evil.example/a.js'),
						finalUrl: 'https://evil.example/a.js',
						contentType: 'application/javascript',
						headers: [
							['Set-Cookie', 'spoof=1; Domain=discord.com; Path=/; Secure'],
						],
						payload: textEncoder.encode('1;'),
					},
					respKey,
				);
				const trailerFrame = makeResponseFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: makeTrailerPayload(2, 5, 0),
					},
					respKey,
				);
				return new Response(concatBytes([htmlFrame, subFrame, trailerFrame]), {
					status: 200,
				});
			},
		},
		getRequestCookies: async (u) =>
			(
				await cookies.get(u, {
					site: 'same-origin',
					navigation: true,
					method: 'GET',
				})
			).header(),
		getDocumentCookies: async (u) =>
			forScript(
				await cookies.get(u, {
					site: 'same-origin',
					navigation: true,
					method: 'GET',
				}),
			)
				.map((c) => `${c.name}=${c.value}`)
				.join('; '),
		onSetCookies: async (entryUrl, setCookies, info) => {
			seenSetCookieCalls.push({ entryUrl, setCookies, info });
			for (const sc of setCookies) {
				await cookies.set(sc, entryUrl, 'http');
			}
		},
		fetchHtml: async () => {
			throw new Error('fetchHtml should not be called when /_pb succeeds');
		},
	});

	await frame.navigate('https://discord.com/login');

	assert.ok(seenReqCookie.includes('__Host-token=worker_secret'));
	assert.equal(seenSetCookieCalls.length, 2);
	assert.equal(seenSetCookieCalls[0].entryUrl, 'https://discord.com/login');
	assert.equal(seenSetCookieCalls[0].info.isTopLevel, true);
	assert.equal(seenSetCookieCalls[1].entryUrl, 'https://evil.example/a.js');
	assert.equal(seenSetCookieCalls[1].info.isTopLevel, false);

	// Guest script must see `locale=en-US` and MUST NOT see HttpOnly `__Host-http` or `spoof`
	const guestCookie = await frame.eval('window.__seenCookie');
	assert.equal(typeof guestCookie, 'string');
	assert.ok(guestCookie.includes('locale=en-US'));
	assert.equal(guestCookie.includes('__Host-http'), false);
	assert.equal(guestCookie.includes('spoof='), false);

	// Confirm jar rejected cross-origin spoof cookie for discord.com
	const jarAfter = await cookies.get('https://discord.com/login', {
		site: 'same-origin',
		navigation: true,
		method: 'GET',
	});
	assert.equal(
		jarAfter.some((c) => c.name === 'spoof'),
		false,
	);
	frame.dispose();

	// Also verify 404 fallback + backoff in ShadowFrame.
	let pb404Calls = 0;
	let fallbackCalls = 0;
	const fallbackFrame = createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: {
			enabled: true,
			endpoint: '/_pb',
			backoffMs: 60_000,
			fetchImpl: async () => {
				pb404Calls += 1;
				return new Response('Not Found', { status: 404 });
			},
		},
		fetchHtml: async (u) => {
			fallbackCalls += 1;
			return { html: `<html><body>Fallback ${u}</body></html>`, url: u };
		},
	});
	await fallbackFrame.navigate('https://example.com/one');
	await fallbackFrame.navigate('https://example.com/two');
	assert.equal(pb404Calls, 1, 'Second nav must be backed off after 404');
	assert.equal(fallbackCalls, 2);
	fallbackFrame.dispose();

	// Verify 502 Bad Gateway from /_pb cancels stream, falls back silently without
	// stalling navigation, and does NOT poison global negative backoff for other sites.
	let pb502Calls = 0;
	let fallback502Calls = 0;
	const edge502 = new EdgeBundleClient({
		endpoint: '/_pb',
		backoffMs: 60_000,
		fetchImpl: async () => {
			pb502Calls += 1;
			return new Response('Bad Gateway', { status: 502 });
		},
	});
	const frame502 = createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: edge502,
		fetchHtml: async (u) => {
			fallback502Calls += 1;
			return { html: `<html><body>Fallback502 ${u}</body></html>`, url: u };
		},
	});
	await frame502.navigate('https://www.speedtest.net/');
	assert.equal(
		edge502.isBackedOff(),
		false,
		'502 must not trigger global backoff',
	);
	await frame502.navigate('https://example.com/after-502');
	assert.equal(
		pb502Calls,
		2,
		'Subsequent navs must still try /_pb after a site 502',
	);
	assert.equal(fallback502Calls, 2);
	frame502.dispose();
});

test('ShadowFrame extractVisibleCookiePairs fallback filters HttpOnly, expired, Max-Age<=0, and CRLF', async () => {
	const makeEl = (tag) => {
		const el = {
			nodeType: 1,
			tagName: String(tag).toUpperCase(),
			localName: String(tag).toLowerCase(),
			attributes: new Map(),
			children: [],
			childNodes: [],
			parentNode: null,
			textContent: '',
			style: {
				setProperty() {},
				removeProperty() {},
				getPropertyValue() {
					return '';
				},
			},
			setAttribute(k, v) {
				this.attributes.set(k, String(v));
			},
			getAttribute(k) {
				return this.attributes.get(k) ?? null;
			},
			removeAttribute(k) {
				this.attributes.delete(k);
			},
			appendChild(child) {
				this.children.push(child);
				this.childNodes.push(child);
				child.parentNode = this;
				return child;
			},
			insertBefore(child, ref) {
				const idx = ref ? this.childNodes.indexOf(ref) : -1;
				if (idx === -1) {
					this.children.push(child);
					this.childNodes.push(child);
				} else {
					this.children.splice(idx, 0, child);
					this.childNodes.splice(idx, 0, child);
				}
				child.parentNode = this;
				return child;
			},
			removeChild(child) {
				const i = this.children.indexOf(child);
				if (i !== -1) this.children.splice(i, 1);
				const j = this.childNodes.indexOf(child);
				if (j !== -1) this.childNodes.splice(j, 1);
				return child;
			},
			addEventListener() {},
			removeEventListener() {},
			attachShadow() {
				return makeEl('#shadow-root');
			},
		};
		return el;
	};
	const hostDoc = {
		createElement: (tag) => makeEl(tag),
		createElementNS: (_ns, tag) => makeEl(tag),
		createTextNode: (text) => ({ nodeType: 3, textContent: text }),
		createComment: (text) => ({ nodeType: 8, textContent: text }),
		head: makeEl('head'),
	};
	const frame = createShadowFrame(hostDoc.createElement('div'), {
		inProcess: true,
		hostDocument: hostDoc,
		edgeBundle: {
			enabled: true,
			endpoint: '/_pb',
			fetchImpl: async (_url, init) => {
				const decoded = decodeRequestForTest(new Uint8Array(init.body));
				const respKey = deriveResponseKey(decoded.key);
				const snapFrame = makeResponseFrame(
					{
						entryType: PB_ENTRY_TYPE.DOM_SNAPSHOT,
						status: 200,
						urlHash: fnv1a64UrlHash('https://cookies.test/'),
						finalUrl: 'https://cookies.test/',
						contentType: 'application/json',
						headers: [
							['Set-Cookie', 'live=1; Path=/'],
							['Set-Cookie', 'secret=hidden; HttpOnly; Path=/'],
							['Set-Cookie', 'dead_max=gone; Max-Age=0; Path=/'],
							['Set-Cookie', 'dead_neg=gone; Max-Age=-10; Path=/'],
							[
								'Set-Cookie',
								'dead_exp=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
							],
							[
								'Set-Cookie',
								'maxage_wins=ok; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600; Path=/',
							],
							['Set-Cookie', 'crlf=safe\r\nSet-Cookie: injected=1; Path=/'],
						],
						payload: textEncoder.encode(
							JSON.stringify({
								version: 1,
								html: '<!doctype html><html><body><script>window.__ck = document.cookie;</script></body></html>',
								title: 'Cookies',
								finalUrl: 'https://cookies.test/',
								executedScripts: [],
								inlineStyles: [],
								ssrNodeCount: 1,
							}),
						),
					},
					respKey,
				);
				const trailerFrame = makeResponseFrame(
					{
						entryType: PB_ENTRY_TYPE.TRAILER,
						status: 200,
						urlHash: 0n,
						payload: makeTrailerPayload(1, 1, 0),
					},
					respKey,
				);
				return new Response(concatBytes([snapFrame, trailerFrame]), {
					status: 200,
					headers: { 'content-type': 'application/octet-stream' },
				});
			},
		},
		fetchHtml: async () => {
			throw new Error('fetchHtml should not be called');
		},
	});
	try {
		await frame.navigate('https://cookies.test/');
		const ck = String(await frame.eval('window.__ck'));
		assert.ok(ck.includes('live=1'), `expected live=1 in ${ck}`);
		assert.ok(
			ck.includes('maxage_wins=ok'),
			`expected maxage_wins=ok in ${ck}`,
		);
		assert.ok(ck.includes('crlf=safe'), `expected crlf=safe in ${ck}`);
		assert.equal(ck.includes('secret='), false);
		assert.equal(ck.includes('dead_max='), false);
		assert.equal(ck.includes('dead_neg='), false);
		assert.equal(ck.includes('dead_exp='), false);
		assert.equal(ck.includes('injected='), false);
	} finally {
		frame.dispose();
	}
});
