import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-badports-bodybytes-docenc-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outBadPorts = join(outDir, 'badPorts.mjs');
	const outBodyBytes = join(outDir, 'bodyBytes.mjs');
	const outDocEnc = join(outDir, 'documentEncodings.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/server/badPorts.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBadPorts,
		}),
		esbuild.build({
			entryPoints: ['src/server/bodyBytes.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBodyBytes,
		}),
		esbuild.build({
			entryPoints: ['src/server/documentEncodings.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outDocEnc,
		}),
	]);
	const [badPorts, bodyBytes, docEnc] = await Promise.all([
		import(pathToFileURL(outBadPorts).href),
		import(pathToFileURL(outBodyBytes).href),
		import(pathToFileURL(outDocEnc).href),
	]);
	return {
		badPorts,
		bodyBytes,
		docEnc,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server badPorts, bodyBytes, and documentEncodings behavioral', async () => {
	const { badPorts, bodyBytes, docEnc, cleanup } = await loadModules();
	try {
		// badPort: default/allowed ports pass, Fetch spec bad ports are blocked
		assert.equal(badPorts.badPort(new URL('https://example.com/')), false);
		assert.equal(badPorts.badPort(new URL('http://example.com:80/')), false);
		assert.equal(badPorts.badPort(new URL('https://example.com:443/')), false);
		assert.equal(badPorts.badPort(new URL('http://example.com:8080/')), false);
		for (const port of [0, 21, 22, 25, 110, 6000, 6667, 6697, 10080]) {
			assert.equal(
				badPorts.badPort(new URL(`http://example.com:${port}/`)),
				true,
				`expected port ${port} to be blocked`,
			);
		}

		// BodyBytes: empty and all-empty chunks
		const empty = new bodyBytes.BodyBytes([new Uint8Array(0)]);
		assert.equal(empty.size, 0);
		assert.equal(empty.bytes.byteLength, 0);
		assert.equal(empty.handOver().byteLength, 0);

		// BodyBytes: single chunk in a larger buffer returns a copy on handOver()
		const backing = new Uint8Array([99, 1, 2, 3, 99]);
		const slice = backing.subarray(1, 4);
		const single = new bodyBytes.BodyBytes([new Uint8Array(0), slice]);
		assert.equal(single.size, 3);
		const singleBuf = single.handOver();
		assert.deepEqual(Array.from(new Uint8Array(singleBuf)), [1, 2, 3]);
		assert.notEqual(singleBuf, backing.buffer);

		// BodyBytes: multi-chunk transfers joined buffer and rebuilds on next .bytes read
		const multi = new bodyBytes.BodyBytes([
			new Uint8Array([10, 20]),
			new Uint8Array(0),
			new Uint8Array([30, 40, 50]),
		]);
		assert.equal(multi.size, 5);
		const transferred = multi.handOver();
		assert.equal(transferred, multi.bytes.buffer);
		structuredClone(transferred, { transfer: [transferred] });
		assert.equal(transferred.byteLength, 0);
		assert.deepEqual(Array.from(multi.bytes), [10, 20, 30, 40, 50]);

		// BodyBytes.read: null body, normal multi-chunk stream, non-Uint8Array error
		const nullBody = await bodyBytes.BodyBytes.read(new Response(null));
		assert.equal(nullBody.size, 0);

		const okStream = new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3]));
				controller.close();
			},
		});
		const fromStream = await bodyBytes.BodyBytes.read(new Response(okStream));
		assert.equal(fromStream.size, 3);
		assert.deepEqual(Array.from(fromStream.bytes), [1, 2, 3]);

		const badStream = new ReadableStream({
			start(controller) {
				controller.enqueue('not-bytes');
				controller.close();
			},
		});
		await assert.rejects(
			() => bodyBytes.BodyBytes.read(new Response(badStream)),
			{ name: 'TypeError', message: /not a Uint8Array/ },
		);

		// documentEncodings: ignores undefined, drops utf-8/utf-16, evicts oldest past 512
		docEnc.rememberDocumentEncoding(undefined, 'shift_jis');
		assert.equal(docEnc.documentEncodingOf(undefined), 'utf-8');
		assert.equal(docEnc.documentEncodingOf('missing'), 'utf-8');

		docEnc.rememberDocumentEncoding('c1', 'shift_jis');
		assert.equal(docEnc.documentEncodingOf('c1'), 'shift_jis');
		docEnc.rememberDocumentEncoding('c1', 'utf-8');
		assert.equal(docEnc.documentEncodingOf('c1'), 'utf-8');

		docEnc.rememberDocumentEncoding('c2', 'windows-1252');
		docEnc.rememberDocumentEncoding('c2', 'utf-16le');
		assert.equal(docEnc.documentEncodingOf('c2'), 'utf-8');

		for (let i = 0; i < 512; i++) {
			docEnc.rememberDocumentEncoding(`id-${i}`, 'shift_jis');
		}
		// Refresh id-0 so id-1 becomes the oldest entry to evict
		docEnc.rememberDocumentEncoding('id-0', 'euc-jp');
		docEnc.rememberDocumentEncoding('id-512', 'big5');
		assert.equal(docEnc.documentEncodingOf('id-0'), 'euc-jp');
		assert.equal(docEnc.documentEncodingOf('id-1'), 'utf-8');
		assert.equal(docEnc.documentEncodingOf('id-512'), 'big5');
	} finally {
		cleanup();
	}
});
