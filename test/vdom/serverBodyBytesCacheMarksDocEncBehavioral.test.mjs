import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-bodybytes-marks-enc-entry.mjs`;
const bundle = `${outDir}server-bodybytes-marks-enc.mjs`;

writeFileSync(
	entry,
	`export { BodyBytes } from ${JSON.stringify(`${root}src/server/bodyBytes.ts`)};
export { CACHE_SECRET_KEY, newCacheSecret, useCacheSecret, cacheMarkOf, keepCacheSecretWith, renewCacheSecret } from ${JSON.stringify(`${root}src/server/cacheMarks.ts`)};
export { rememberDocumentEncoding, documentEncodingOf } from ${JSON.stringify(`${root}src/server/documentEncodings.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	BodyBytes,
	CACHE_SECRET_KEY,
	newCacheSecret,
	useCacheSecret,
	cacheMarkOf,
	keepCacheSecretWith,
	renewCacheSecret,
	rememberDocumentEncoding,
	documentEncodingOf,
} = await import(pathToFileURL(bundle).href);

test('BodyBytes reads empty, single-chunk, and multi-chunk bodies and survives handover', async () => {
	const empty = await BodyBytes.read(new Response(null));
	assert.equal(empty.size, 0);
	assert.equal(empty.handOver().byteLength, 0);

	const single = new BodyBytes([new Uint8Array([1, 2, 3]), new Uint8Array(0)]);
	assert.equal(single.size, 3);
	assert.deepEqual([...new Uint8Array(single.handOver())], [1, 2, 3]);
	assert.deepEqual([...single.bytes], [1, 2, 3]);

	const multi = new BodyBytes([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
	assert.equal(multi.size, 4);
	assert.deepEqual([...multi.bytes], [1, 2, 3, 4]);
	const handed = multi.handOver();
	// Simulate transferring the buffer by detaching or checking content
	assert.deepEqual([...new Uint8Array(handed)], [1, 2, 3, 4]);

	const fromResp = await BodyBytes.read(new Response('hello'));
	assert.equal(new TextDecoder().decode(fromResp.bytes), 'hello');

	const badStream = new ReadableStream({
		start(controller) {
			controller.enqueue('not-bytes');
			controller.close();
		},
	});
	await assert.rejects(
		() => BodyBytes.read(new Response(badStream)),
		TypeError,
	);
});

test('cacheMarks validates secret, caches marks per site/controller, and rotates safely', async () => {
	assert.equal(CACHE_SECRET_KEY, 'cacheMarkSecret');
	assert.equal(cacheMarkOf('https://example.com'), '');

	useCacheSecret('not-hex');
	assert.equal(cacheMarkOf('https://example.com'), '');

	const s1 = newCacheSecret();
	assert.match(s1, /^[0-9a-f]{64}$/);
	useCacheSecret(s1);
	const m1 = cacheMarkOf('https://example.com');
	const m2 = cacheMarkOf('https://example.com', 'sw-1');
	assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
	assert.notEqual(m1, m2);
	assert.equal(cacheMarkOf(null), '');
	assert.equal(cacheMarkOf('https://example.com'), m1);

	let kept = '';
	keepCacheSecretWith(async (next) => {
		kept = next;
	});
	await renewCacheSecret();
	assert.match(kept, /^[0-9a-f]{64}$/);
	assert.notEqual(kept, s1);
	assert.notEqual(cacheMarkOf('https://example.com'), m1);

	keepCacheSecretWith(async () => {
		throw new Error('storage down');
	});
	await renewCacheSecret();
});

test('documentEncodings keeps legacy encodings and drops utf-8/utf-16', () => {
	assert.equal(documentEncodingOf(undefined), 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding(undefined, 'shift_jis');
	rememberDocumentEncoding('c1', 'windows-1252');
	assert.equal(documentEncodingOf('c1'), 'windows-1252');
	rememberDocumentEncoding('c1', 'utf-8');
	assert.equal(documentEncodingOf('c1'), 'utf-8');
	rememberDocumentEncoding('c2', 'utf-16le');
	assert.equal(documentEncodingOf('c2'), 'utf-8');
});
