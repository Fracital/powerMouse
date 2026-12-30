import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync } from 'node:zlib';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}brotli-dec-trap-recovery-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/edgeBundleWire.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const { decompressBrotliWasm, initBrotliDecWasm, resetBrotliDecWasmForTest } =
	await import(pathToFileURL(bundlePath).href);

const BROTLI_WASM_SHARED_KEY = Symbol.for('stomp.brotliDecWasm');

afterEach(() => {
	resetBrotliDecWasmForTest();
});

describe('decompressBrotliWasm edge cases and trap recovery', () => {
	test('roundtrips valid brotli payload', async () => {
		const input = new TextEncoder().encode('hello brotli wasm world');
		const compressed = new Uint8Array(brotliCompressSync(input));
		const out = await decompressBrotliWasm(compressed);
		assert.deepEqual(out, input);
	});

	test('rejects zero-length and corrupt streams cleanly', async () => {
		await assert.rejects(
			() => decompressBrotliWasm(new Uint8Array(0)),
			/Invalid brotli stream/,
		);
		await assert.rejects(
			() => decompressBrotliWasm(new Uint8Array([0xff, 0xff, 0xff, 0xff])),
			/Invalid brotli stream/,
		);
	});

	test('rejects streams inflating past maxBytes with RangeError', async () => {
		const input = new Uint8Array(1024).fill(0x41);
		const compressed = new Uint8Array(brotliCompressSync(input));
		await assert.rejects(
			() => decompressBrotliWasm(compressed, 16),
			(err) =>
				err instanceof RangeError && /inflates past 16 bytes/.test(err.message),
		);
	});

	test('clears poisoned instance on trap without masking original error', async () => {
		assert.equal(initBrotliDecWasm(), true);
		const shared = globalThis[BROTLI_WASM_SHARED_KEY];
		const orig = shared.exports;
		assert.ok(orig, 'expected initialized brotliDec exports');

		let deallocCalled = false;
		const poisoned = {
			...orig,
			decompress() {
				throw new WebAssembly.RuntimeError('simulated trap');
			},
			dealloc() {
				deallocCalled = true;
				throw new Error('dealloc must not mask trap');
			},
		};
		shared.exports = poisoned;

		await assert.rejects(
			() => decompressBrotliWasm(new Uint8Array([0x01, 0x02])),
			(err) =>
				err instanceof WebAssembly.RuntimeError &&
				/simulated trap/.test(err.message),
		);
		assert.equal(deallocCalled, false);
		assert.equal(shared.exports, null);

		// Next call re-instantiates cleanly and succeeds.
		const input = new TextEncoder().encode('recovered after trap');
		const out = await decompressBrotliWasm(
			new Uint8Array(brotliCompressSync(input)),
		);
		assert.deepEqual(out, input);
	});
});
