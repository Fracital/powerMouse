import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWasmModules() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/wasmModules.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

// Minimal valid WebAssembly module binary (magic + version).
const TINY_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);
const WASM_CACHE_SYMBOL = Symbol.for('stomp.vdomWasmModules');

test('wasmModules skips file: scope, cancels non-ok body, falls back from compileStreaming, and retries failures', async () => {
	const origFetch = globalThis.fetch;
	const origCompileStreaming = WebAssembly.compileStreaming;
	delete globalThis[WASM_CACHE_SYMBOL];

	const requested = [];
	let cancelled = 0;
	let shouldFail = true;

	globalThis.fetch = async (url) => {
		requested.push(String(url));
		if (shouldFail) {
			return {
				ok: false,
				body: {
					cancel() {
						cancelled++;
						return Promise.resolve();
					},
				},
			};
		}
		return {
			ok: true,
			clone() {
				return this;
			},
			arrayBuffer: async () => TINY_WASM.slice().buffer,
		};
	};
	WebAssembly.compileStreaming = async () => {
		throw new TypeError('bad mime');
	};

	try {
		const { getOrLoadPrecompiledWasmModule, getCachedVdomWasmModules } =
			await loadWasmModules();

		const missed = await getOrLoadPrecompiledWasmModule(
			'lowerer',
			'file:///local/',
		);
		assert.equal(missed, undefined);
		assert.equal(
			requested.some((u) => u.startsWith('file:')),
			false,
		);
		assert.equal(cancelled, requested.length);
		assert.ok(cancelled >= 2);

		// Retry after clearing failure succeeds via arrayBuffer fallback.
		shouldFail = false;
		const mod = await getOrLoadPrecompiledWasmModule('lowerer', '/custom');
		assert.ok(mod instanceof WebAssembly.Module);
		assert.equal(getCachedVdomWasmModules().lowerer, mod);
	} finally {
		globalThis.fetch = origFetch;
		WebAssembly.compileStreaming = origCompileStreaming;
		delete globalThis[WASM_CACHE_SYMBOL];
	}
});

test('sendWasmModulesToWorker posts synchronously when cached and swallows postMessage errors', async () => {
	const origFetch = globalThis.fetch;
	delete globalThis[WASM_CACHE_SYMBOL];

	try {
		const { sendWasmModulesToWorker } = await loadWasmModules();
		const mod = await WebAssembly.compile(TINY_WASM);
		globalThis[WASM_CACHE_SYMBOL] = {
			compiledModules: {
				lowerer: mod,
				scopedCss: mod,
				vdomCore: mod,
			},
			modulePromises: {},
			loadPromise: null,
		};

		const posted = [];
		sendWasmModulesToWorker(
			{
				postMessage(msg) {
					posted.push(msg);
				},
			},
			'tab-42',
		);
		assert.equal(posted.length, 1);
		assert.equal(posted[0].type, 'STOMP_WASM_MODULES');
		assert.equal(posted[0].tabId, 'tab-42');
		assert.equal(posted[0].lowerer, mod);
		assert.equal(posted[0].scopedCss, mod);
		assert.equal(posted[0].vdomCore, mod);

		// Throwing worker postMessage does not propagate.
		assert.doesNotThrow(() =>
			sendWasmModulesToWorker(
				{
					postMessage() {
						throw new Error('worker dead');
					},
				},
				'tab-99',
			),
		);
	} finally {
		globalThis.fetch = origFetch;
		delete globalThis[WASM_CACHE_SYMBOL];
	}
});
