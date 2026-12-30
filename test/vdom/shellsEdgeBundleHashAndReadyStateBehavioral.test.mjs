import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function referenceFnv1a64(input) {
	const bytes = new TextEncoder().encode(input);
	let h = 0xcbf29ce484222325n;
	const mask = 0xffffffffffffffffn;
	for (const b of bytes) {
		h ^= BigInt(b);
		h = (h * 0x100000001b3n) & mask;
	}
	return h;
}

test('edgeBundleHash fnv1a64UrlHash matches reference 64-bit FNV-1a on ASCII, UTF-8, emoji, and lone surrogates', async () => {
	const { fnv1a64UrlHash } = await load('src/edgeBundleHash.ts');
	for (const s of [
		'',
		'https://example.com/',
		'https://example.com/café?q=🚀',
		'lone-\ud800-high-\udc00-low',
	]) {
		assert.equal(fnv1a64UrlHash(s), referenceFnv1a64(s));
	}
});

test('edgeBundleWire round-trips requests, XOR masking, trailers, manifests, snapshots, state, and wasm heaps', async () => {
	const wire = await load('src/edgeBundleWire.ts');
	const key = Uint8Array.from({ length: 16 }, (_, i) => (i * 17 + 5) & 255);
	const respKey = wire.deriveResponseKey(key);
	assert.equal(respKey[0], key[0] ^ wire.PB_RESP_XOR_MASK);

	const data = Uint8Array.from({ length: 97 }, (_, i) => (i * 13) & 255);
	const orig = data.slice();
	wire.xorMaskInPlace(data, key, 3);
	assert.notDeepEqual(data, orig);
	wire.xorMaskInPlace(data, key, 3);
	assert.deepEqual(data, orig);

	const encodedReq = wire.encodePageBundleRequest({
		url: 'https://a.test/page',
		method: 'POST',
		key,
		headers: [['accept', 'text/html']],
		cacheHashes: [wire.fnv1a64UrlHash('https://a.test/a.js')],
		body: 'hello',
	});
	const decodedReq = wire.decodePageBundleRequest(encodedReq.bytes);
	assert.equal(decodedReq.url, 'https://a.test/page');
	assert.equal(decodedReq.method, 'POST');
	assert.deepEqual(decodedReq.headers, [['accept', 'text/html']]);
	assert.equal(decodedReq.cacheHashes.length, 1);
	assert.equal(new TextDecoder().decode(decodedReq.body), 'hello');

	const stats = { totalEntries: 7, edgeElapsedMs: 123, skippedCached: 2 };
	assert.deepEqual(
		wire.decodeTrailerPayload(wire.encodeTrailerPayload(stats)),
		stats,
	);
	assert.throws(() => wire.decodeTrailerPayload(new Uint8Array(4)), RangeError);

	assert.deepEqual(
		wire.decodeManifestPayload(
			wire.encodeManifestPayload([
				'https://a.test/1.js#frag',
				'  ',
				'https://a.test/2.css',
			]),
		),
		['https://a.test/1.js', 'https://a.test/2.css'],
	);

	const snap = {
		version: 1,
		html: '<p>hi</p>',
		title: 'T',
		finalUrl: 'https://a.test/',
		executedScripts: ['s1'],
		inlineStyles: ['c1'],
		ssrNodeCount: 2,
	};
	assert.deepEqual(
		wire.decodeDomSnapshotPayload(wire.encodeDomSnapshotPayload(snap)),
		snap,
	);

	const state = {
		version: 1,
		executedScripts: ['s1'],
		globals: { x: 1 },
		storage: { localStorage: { k: 'v' }, sessionStorage: {} },
		cookies: ['a=1'],
		pendingTimers: [],
		stats: { ssrMs: 5, scriptsExecuted: 1, domMutations: 3 },
	};
	assert.deepEqual(
		wire.decodeStateHydratePayload(wire.encodeStateHydratePayload(state)),
		state,
	);

	const heap = {
		version: 1,
		wasmBinary: new Uint8Array([0, 97, 115, 109]),
		wasmHash: 42n,
		heapTop: 64,
		heapBytes: new Uint8Array([1, 2, 3]),
		listeners: [{ nodeId: 1, eventType: 'click', closurePtr: 8 }],
		debugInfo: { ok: true },
	};
	assert.deepEqual(
		wire.decodeWasmHeapPayload(wire.encodeWasmHeapPayload(heap)),
		heap,
	);
});

test('readyStateWire computes digests and verifies valid, expired, and tampered bundles', async () => {
	const rs = await load('src/readyStateWire.ts');
	const snap = new TextEncoder().encode('<main>ok</main>');
	const state = new TextEncoder().encode('{}');
	const digest = await rs.readyBundleDigest(snap, state);
	assert.match(digest, /^[0-9a-f]{64}$/);

	const payload = {
		version: 1,
		rule: 'home',
		firedBy: ['selector', 'load'],
		elapsedMs: 120,
		nodeCount: 5,
		singleUse: false,
		capturedAt: 1000,
		ttlMs: 5000,
		digest,
	};
	const entry = rs.buildReadyStateEntry('https://a.test/', payload);
	assert.equal(entry.entryType, 0x0d);

	const ok = await rs.verifyReadyBundle(entry.payload, snap, state, 2000);
	assert.equal(ok.ok, true);

	const expired = await rs.verifyReadyBundle(
		entry.payload,
		snap,
		state,
		1000 + 5000 + rs.READY_CLOCK_SKEW_MS + 1,
	);
	assert.deepEqual(expired, { ok: false, reason: 'expired' });

	const tampered = await rs.verifyReadyBundle(
		entry.payload,
		new TextEncoder().encode('<main>bad</main>'),
		state,
		2000,
	);
	assert.deepEqual(tampered, { ok: false, reason: 'digest mismatch' });
});

test('htmlShell and xmlShell build escaped shells and select safe XML encodings', async () => {
	const [
		{ gapView, modifyHTML, modifyHTMLStreamed, leftKept },
		{ xmlShellEncoding, modifyXML },
		{ default: StompURL },
		Codecs,
	] = await Promise.all([
		load('src/htmlShell.ts'),
		load('src/xmlShell.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);

	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const url = new StompURL(
		'https://a.test/doc?x=</script>#h',
		config.codec,
		config.directory,
	);

	const gap = gapView(url.url, 'https://ref.test/</script>');
	assert.ok(gap.includes('\\u003c/script>'));
	assert.ok(!gap.includes('#h'));

	assert.equal(
		leftKept(
			'$P$s',
			new StompURL('data:text/html,x', config.codec, config.directory),
		),
		'',
	);

	const html = modifyHTML(
		'<p>hi</p>',
		url,
		config,
		false,
		{ referrer: 'https://ref.test/' },
		'abc-123',
		undefined,
		null,
		false,
		null,
		undefined,
		true,
	);
	assert.ok(html.includes('nonce="abc-123"'));
	assert.ok(html.includes('loadHTML('));
	assert.ok(html.includes('rewriterLib'));

	const streamed = modifyHTMLStreamed('<p>s</p>', url, config);
	assert.ok(streamed.head.includes('<!DOCTYPE HTML>'));
	assert.ok(streamed.tail(null).includes('</body></html>'));

	assert.equal(
		xmlShellEncoding('<root a="café"/>', 'iso-8859-1'),
		'iso-8859-1',
	);
	assert.equal(xmlShellEncoding('<root café="1"/>', 'iso-8859-1'), 'utf-8');
	const xml = modifyXML(
		'<svg xmlns="http://www.w3.org/2000/svg"><text>hi</text></svg>',
		url,
		config,
		'image/svg+xml',
	);
	assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'));
	assert.ok(xml.includes('loadXML('));
});
