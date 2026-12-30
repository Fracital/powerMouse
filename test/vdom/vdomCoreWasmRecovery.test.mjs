import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}vdom-core-wasm-recovery-bundle.mjs`;
const threadBundlePath = `${outDir}wasm-thread-recovery-bundle.mjs`;

await esbuild.build({
	entryPoints: [`${root}src/vdom/vdomCoreWasm.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

await esbuild.build({
	entryPoints: [`${root}src/wasm/thread.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: threadBundlePath,
	logLevel: 'silent',
});

const validWasmBytes = readFileSync(`${root}src/wasm/vdomCore.wasm`);

describe('vdomCoreWasm preload cancel/retry and trap recovery', () => {
	test('preloadVdomCoreWasm cancels non-ok response bodies and retries after failure', async () => {
		const mod = await import(`${pathToFileURL(bundlePath).href}?preload=1`);
		const origGetBuiltin = process.getBuiltinModule;
		const origFetch = globalThis.fetch;

		process.getBuiltinModule = undefined;
		let cancelledCount = 0;
		let fetchCount = 0;

		try {
			globalThis.fetch = async () => {
				fetchCount++;
				return new Response(
					new ReadableStream({
						cancel() {
							cancelledCount++;
						},
					}),
					{ status: 404, headers: { 'content-type': 'text/plain' } },
				);
			};

			const first = await mod.preloadVdomCoreWasm();
			assert.equal(first, false);
			assert.ok(fetchCount >= 1);
			assert.equal(cancelledCount, fetchCount);

			const retriesBefore = fetchCount;
			globalThis.fetch = async () => {
				fetchCount++;
				return new Response(validWasmBytes, {
					status: 200,
					headers: { 'content-type': 'application/wasm' },
				});
			};

			const second = await mod.preloadVdomCoreWasm();
			assert.equal(second, true);
			assert.equal(fetchCount, retriesBefore + 1);
			assert.equal(mod.isVdomCoreWasmReady(), true);
		} finally {
			process.getBuiltinModule = origGetBuiltin;
			globalThis.fetch = origFetch;
		}
	});

	test('drops poisoned instance on trap and re-instantiates cleanly from wasmModule', async () => {
		const mod = await import(`${pathToFileURL(bundlePath).href}?trap=1`);
		const OrigInstance = WebAssembly.Instance;
		let deallocCalledAfterTrap = false;
		let clearOutCalledAfterTrap = false;
		let instanceCalls = 0;

		try {
			WebAssembly.Instance = function FakeInstance(wasmMod, imports) {
				instanceCalls++;
				const real = new OrigInstance(wasmMod, imports);
				if (instanceCalls === 1) {
					return {
						exports: {
							...real.exports,
							lz4_compress() {
								throw new WebAssembly.RuntimeError('simulated compress trap');
							},
							lz4_decompress() {
								throw new WebAssembly.RuntimeError('simulated decompress trap');
							},
							tokenize_html() {
								throw new WebAssembly.RuntimeError('simulated tokenize trap');
							},
							dealloc() {
								deallocCalledAfterTrap = true;
							},
							clear_out() {
								clearOutCalledAfterTrap = true;
							},
						},
					};
				}
				return real;
			};

			assert.equal(mod.initVdomCoreWasm(validWasmBytes), true);
			assert.equal(mod.lz4CompressWasm(new Uint8Array([1, 2, 3, 4])), null);
			assert.equal(deallocCalledAfterTrap, false);
			assert.equal(clearOutCalledAfterTrap, false);

			// Next call re-instantiates cleanly from the cached WebAssembly.Module.
			const comp = mod.lz4CompressWasm(new Uint8Array([1, 2, 3, 4]));
			assert.ok(comp instanceof Uint8Array);
			assert.equal(instanceCalls, 2);

			const decomp = mod.lz4DecompressWasm(comp, 64);
			assert.deepEqual(decomp, new Uint8Array([1, 2, 3, 4]));

			const tok = mod.tokenizeHtmlWasm('<p>ok</p>');
			assert.ok(tok instanceof Uint8Array && tok.byteLength > 4);
		} finally {
			WebAssembly.Instance = OrigInstance;
		}
	});
});

describe('wasm/thread adoptModules cleanup', () => {
	test('clears pending set cleanly after invalid module bytes fail to compile', async () => {
		const thread = await import(pathToFileURL(threadBundlePath).href);
		const origWarn = console.warn;
		console.warn = () => {};
		try {
			const bad = new Uint8Array([0xde, 0xad, 0xbe, 0xef]).buffer;
			await thread.adoptModules({ core: bad });
			const held = await thread.heldModules();
			assert.deepEqual(held, []);
		} finally {
			console.warn = origWarn;
		}
	});
});
