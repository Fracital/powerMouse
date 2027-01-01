import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadEdgeBundleWire() {
	const entry = path.resolve('src/edgeBundleWire.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { encodePageBundleRequest, decodePageBundleRequest, fnv1a64UrlHash, normalizeWsHandoffUrl, xorMaskInPlace, deriveResponseKey } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/edgeBundleWire.ts request roundtrip, hashing, WS handoff URL, and xorMaskInPlace', () => {
	it('roundtrips encodePageBundleRequest/decodePageBundleRequest with headers and keys', async () => {
		const {
			encodePageBundleRequest,
			decodePageBundleRequest,
			deriveResponseKey,
		} = await loadEdgeBundleWire();

		const encoded = encodePageBundleRequest({
			url: 'https://example.test/app?x=1',
			method: 'GET',
			headers: [
				['accept', 'text/html'],
				['accept-language', 'en-US'],
			],
		});
		assert.ok(encoded.bytes instanceof Uint8Array);
		assert.equal(encoded.key.length, 16);
		assert.deepEqual(
			Array.from(encoded.responseKey),
			Array.from(deriveResponseKey(encoded.key)),
		);

		const decoded = decodePageBundleRequest(encoded.bytes);
		assert.equal(decoded.url, 'https://example.test/app?x=1');
		assert.equal(decoded.method, 'GET');
		assert.deepEqual(decoded.headers, [
			['accept', 'text/html'],
			['accept-language', 'en-US'],
		]);
		assert.deepEqual(Array.from(decoded.key), Array.from(encoded.key));
		assert.deepEqual(
			Array.from(decoded.responseKey),
			Array.from(encoded.responseKey),
		);
	});

	it('hashes URLs deterministically, normalizes WS handoff URLs, and applies xorMaskInPlace as an involution', async () => {
		const { fnv1a64UrlHash, normalizeWsHandoffUrl, xorMaskInPlace } =
			await loadEdgeBundleWire();

		const h1 = fnv1a64UrlHash('https://example.test/a');
		const h2 = fnv1a64UrlHash('https://example.test/a');
		const h3 = fnv1a64UrlHash('https://example.test/b');
		assert.equal(typeof h1, 'bigint');
		assert.equal(h1, h2);
		assert.notEqual(h1, h3);

		assert.equal(
			normalizeWsHandoffUrl('wss://ws.example.test/socket?v=1'),
			'wss://ws.example.test/socket?v=1',
		);
		assert.equal(normalizeWsHandoffUrl('https://ws.example.test/socket'), null);
		assert.equal(normalizeWsHandoffUrl('not a url'), null);

		const key = new Uint8Array(16).map((_, i) => (i * 17 + 3) & 0xff);
		const orig = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 42, 99]);
		const buf = orig.slice();
		xorMaskInPlace(buf, key);
		assert.notDeepEqual(Array.from(buf), Array.from(orig));
		xorMaskInPlace(buf, key);
		assert.deepEqual(Array.from(buf), Array.from(orig));
	});
});
