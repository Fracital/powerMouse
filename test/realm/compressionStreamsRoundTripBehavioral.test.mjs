import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w401-beh-'));
	const out = path.join(dir, 'wave3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

async function runStream(stream, chunks) {
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	const out = [];
	const readAll = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			out.push(value);
		}
	})();
	const writeAll = (async () => {
		for (const chunk of chunks) {
			await writer.write(chunk);
		}
		await writer.close();
	})();
	await Promise.all([readAll, writeAll]);
	const total = out.reduce((n, c) => n + c.byteLength, 0);
	const merged = new Uint8Array(total);
	let off = 0;
	for (const c of out) {
		merged.set(c, off);
		off += c.byteLength;
	}
	return merged;
}

test('VirtualCompressionStream and VirtualDecompressionStream round-trip gzip, deflate, deflate-raw', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		const chunks = [
			enc.encode('alpha beta gamma '.repeat(40)),
			enc.encode('delta epsilon zeta '.repeat(40)),
		];
		const expected =
			'alpha beta gamma '.repeat(40) + 'delta epsilon zeta '.repeat(40);

		for (const format of ['gzip', 'deflate', 'deflate-raw']) {
			const compressed = await runStream(
				new mod.VirtualCompressionStream(format),
				chunks,
			);
			assert.ok(compressed.byteLength > 0);
			assert.ok(compressed.byteLength < expected.length);

			const restored = await runStream(
				new mod.VirtualDecompressionStream(format),
				[compressed],
			);
			assert.equal(dec.decode(restored), expected);

			const emptyCompressed = await runStream(
				new mod.VirtualCompressionStream(format),
				[],
			);
			const emptyRestored = await runStream(
				new mod.VirtualDecompressionStream(format),
				[emptyCompressed],
			);
			assert.equal(emptyRestored.byteLength, 0);
		}
	} finally {
		await cleanup();
	}
});

test('VirtualCompressionStream validates format and decompression rejects corrupt data', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(
			() => new mod.VirtualCompressionStream('brotli-bad'),
			TypeError,
		);
		assert.throws(() => new mod.VirtualDecompressionStream('lz4'), TypeError);

		await assert.rejects(() =>
			runStream(new mod.VirtualDecompressionStream('gzip'), [
				new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
			]),
		);
	} finally {
		await cleanup();
	}
});
