import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w370-beh-'));
	const out = path.join(dir, 'combined.mjs');
	await build({
		stdin: {
			contents: `
				export * from './src/realm/mdnWebPlatform.ts';
				export * from './src/realm/mdnWave3Platform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		w3: mod,
		wp: mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

async function collectBytes(stream) {
	const reader = stream.getReader();
	const chunks = [];
	let total = 0;
	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		const u8 = new Uint8Array(value);
		chunks.push(u8);
		total += u8.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

test('VirtualCompressionStream and VirtualDecompressionStream gzip/deflate/deflate-raw round-trips', async () => {
	const { w3, cleanup } = await loadModules();
	try {
		assert.throws(() => new w3.VirtualCompressionStream('brotli'), TypeError);
		assert.throws(() => new w3.VirtualDecompressionStream('lz4'), TypeError);

		const input = new TextEncoder().encode(
			'hello-wave3-compression-'.repeat(8),
		);
		for (const fmt of ['gzip', 'deflate', 'deflate-raw']) {
			const cs = new w3.VirtualCompressionStream(fmt);
			const ds = new w3.VirtualDecompressionStream(fmt);
			const w = cs.writable.getWriter();
			w.write(input);
			w.close();
			const compressed = await collectBytes(cs.readable);
			const dw = ds.writable.getWriter();
			dw.write(compressed);
			dw.close();
			const decompressed = await collectBytes(ds.readable);
			assert.deepEqual(Array.from(decompressed), Array.from(input));
		}
	} finally {
		await cleanup();
	}
});

test('VirtualFileReader readAsText, readAsArrayBuffer, and readAsDataURL', async () => {
	const { w3, wp, cleanup } = await loadModules();
	try {
		const blob = new wp.VirtualBlob(['hello world'], { type: 'text/plain' });

		const r1 = new w3.VirtualFileReader();
		const text = await new Promise((resolve) => {
			r1.addEventListener('load', () => resolve(r1.result));
			r1.readAsText(blob);
		});
		assert.equal(text, 'hello world');
		assert.equal(r1.readyState, 2);

		const r2 = new w3.VirtualFileReader();
		const ab = await new Promise((resolve) => {
			r2.addEventListener('load', () => resolve(r2.result));
			r2.readAsArrayBuffer(blob);
		});
		assert.equal(new TextDecoder().decode(ab), 'hello world');

		const r3 = new w3.VirtualFileReader();
		const dataUrl = await new Promise((resolve) => {
			r3.addEventListener('load', () => resolve(r3.result));
			r3.readAsDataURL(blob);
		});
		assert.equal(dataUrl, 'data:text/plain;base64,aGVsbG8gd29ybGQ=');
	} finally {
		await cleanup();
	}
});
