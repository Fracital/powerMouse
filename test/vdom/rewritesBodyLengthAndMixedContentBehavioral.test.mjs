import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewrites() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/rewrites.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

const plainCodec = {
	encode: (s) => s,
	decode: (s) => s,
};

test('bodyLength measures UTF-8 strings, Blob, ArrayBuffer, views, and returns null for streams', async () => {
	const { bodyLength, statusEmpty } = await loadRewrites();

	assert.deepEqual(statusEmpty, [101, 204, 205, 304]);
	assert.equal(bodyLength(''), 0);
	assert.equal(bodyLength('abc'), 3);
	// 2-byte (U+00E9), 3-byte (U+20AC), 4-byte surrogate pair (U+1F600), lone surrogate (3 bytes).
	assert.equal(bodyLength('\u00e9\u20ac\uD83D\uDE00\uD800'), 2 + 3 + 4 + 3);
	assert.equal(bodyLength(new Blob(['hello'])), 5);
	assert.equal(bodyLength(new ArrayBuffer(12)), 12);
	const view = new Uint8Array(new ArrayBuffer(16), 4, 6);
	assert.equal(bodyLength(view), 6);
	assert.equal(bodyLength(new FormData()), null);
	assert.equal(bodyLength(new ReadableStream()), null);
});

test('departingMixedContent ignores top-level and unrouted requests, blocks or upgrades nested http requests', async () => {
	const { departingMixedContent } = await loadRewrites();

	const rewriter = {
		directory: '/stomp/',
		codec: plainCodec,
	};
	const httpRouted =
		'https://proxy.example/stomp/xhr/http://insecure.example/data';

	// Top-level navigation (top === null) is never mixed content.
	assert.equal(
		departingMixedContent(new Request(httpRouted), null, null, rewriter),
		null,
	);
	// Unrouted URL returns null.
	assert.equal(
		departingMixedContent(
			new Request('https://other.example/foo'),
			null,
			'https://top.example',
			rewriter,
		),
		null,
	);
	// Nested insecure request under https top is blocked (204).
	const blocked = departingMixedContent(
		new Request(httpRouted),
		null,
		'https://top.example',
		rewriter,
	);
	assert.ok(blocked);
	assert.equal(blocked.status, 204);

	// With shields HTTPS upgrade enabled for the top host, it upgrades with 307.
	const upgraded = departingMixedContent(
		new Request(httpRouted),
		null,
		'https://top.example',
		{
			...rewriter,
			shields: { httpsUpgrade: (host) => host === 'top.example' },
		},
	);
	assert.ok(upgraded);
	assert.equal(upgraded.status, 307);
	assert.equal(upgraded.headers.get('cache-control'), 'no-store');
	assert.ok(
		upgraded.headers.get('location')?.includes('https://insecure.example/data'),
	);
});
