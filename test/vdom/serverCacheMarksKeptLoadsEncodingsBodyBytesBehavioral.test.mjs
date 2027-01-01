import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const cacheMarks = await loadModule('src/server/cacheMarks.ts');
const keptLoads = await loadModule('src/server/keptLoads.ts');
const docEnc = await loadModule('src/server/documentEncodings.ts');
const { BodyBytes } = await loadModule('src/server/bodyBytes.ts');

describe('src/server/cacheMarks', () => {
	test('validates 64-hex secret, derives 16-char base64url marks, and rotates on renewCacheSecret', async () => {
		assert.equal(cacheMarks.cacheMarkOf('https://a.example'), '');
		cacheMarks.useCacheSecret('not-hex');
		assert.equal(cacheMarks.cacheMarkOf('https://a.example'), '');

		const secret = cacheMarks.newCacheSecret();
		assert.match(secret, /^[0-9a-f]{64}$/);
		let stored = '';
		cacheMarks.keepCacheSecretWith(async (next) => {
			stored = next;
		});
		cacheMarks.useCacheSecret(secret);
		const m1 = cacheMarks.cacheMarkOf('https://a.example', 'sw1');
		assert.match(m1, /^[A-Za-z0-9_-]{16}$/);
		assert.equal(cacheMarks.cacheMarkOf('https://a.example', 'sw1'), m1);
		assert.equal(cacheMarks.cacheMarkOf(null), '');

		await cacheMarks.renewCacheSecret();
		assert.match(stored, /^[0-9a-f]{64}$/);
		assert.notEqual(stored, secret);
		assert.notEqual(cacheMarks.cacheMarkOf('https://a.example', 'sw1'), m1);
	});
});

describe('src/server/keptLoads', () => {
	test('notes loads by hash-stripped URL in FIFO order', () => {
		keptLoads.noteKeptLoad('https://proxy.example/a.js#frag', 1, undefined);
		keptLoads.noteKeptLoad('https://proxy.example/a.js', 2, undefined);
		const [entries] = keptLoads.keptLoads(['https://proxy.example/a.js#other']);
		assert.equal(entries.length, 2);
		assert.equal(entries[0][1], 1);
		assert.equal(entries[1][1], 2);
	});
});

describe('src/server/documentEncodings', () => {
	test('keeps legacy encodings and drops utf-8/utf-16', () => {
		docEnc.rememberDocumentEncoding('c-legacy', 'windows-1252');
		assert.equal(docEnc.documentEncodingOf('c-legacy'), 'windows-1252');
		docEnc.rememberDocumentEncoding('c-legacy', 'utf-8');
		assert.equal(docEnc.documentEncodingOf('c-legacy'), 'utf-8');
		docEnc.rememberDocumentEncoding('c-u16', 'utf-16le');
		assert.equal(docEnc.documentEncodingOf('c-u16'), 'utf-8');
	});
});

describe('src/server/bodyBytes', () => {
	test('handles empty, single-chunk copy, and multi-chunk transfer with re-join', async () => {
		const empty = new BodyBytes([]);
		assert.equal(empty.size, 0);
		assert.equal(empty.handOver().byteLength, 0);

		const single = new BodyBytes([new Uint8Array([1, 2, 3])]);
		const copied = single.handOver();
		assert.deepEqual([...new Uint8Array(copied)], [1, 2, 3]);
		assert.deepEqual([...single.bytes], [1, 2, 3]);

		const multi = new BodyBytes([
			new Uint8Array([10, 20]),
			new Uint8Array([30, 40]),
		]);
		const buf = multi.handOver();
		structuredClone(buf, { transfer: [buf] });
		// After transfer detaches the buffer, .bytes re-joins from #chunks.
		assert.deepEqual([...multi.bytes], [10, 20, 30, 40]);

		const fromRes = await BodyBytes.read(new Response('hello'));
		assert.equal(new TextDecoder().decode(fromRes.bytes), 'hello');
	});
});
