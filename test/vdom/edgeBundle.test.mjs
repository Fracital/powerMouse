import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
	ClientCacheManifest,
	decodePageBundleStream,
	deriveResponseKey,
	EdgeBundleClient,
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
} from '../../src/vdom/EdgeBundleClient.ts';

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

test('EdgeBundleClient <-> Rust stomp_edge: bit-exact FNV-1a parity & full binary round-trip', async () => {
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
