import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

// Minimal valid WebAssembly binary (magic + version 1).
const EMPTY_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);
const WASM_CACHE_SYMBOL = Symbol.for('stomp.vdomWasmModules');

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getOrLoadPrecompiledWasmModule,
					getCachedVdomWasmModules,
					sendWasmModulesToWorker,
				} from './src/vdom/wasmModules.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('getOrLoadPrecompiledWasmModule deduplicates concurrent loads and caches modules', async () => {
	const prevCache = globalThis[WASM_CACHE_SYMBOL];
	const prevFetch = globalThis.fetch;
	delete globalThis[WASM_CACHE_SYMBOL];
	const requested = [];
	globalThis.fetch = async (url) => {
		requested.push(String(url));
		return new Response(EMPTY_WASM, {
			status: 200,
			headers: { 'content-type': 'application/wasm' },
		});
	};
	try {
		const { getOrLoadPrecompiledWasmModule, getCachedVdomWasmModules } =
			await loadModule();
		const [m1, m2] = await Promise.all([
			getOrLoadPrecompiledWasmModule('lowerer', '/custom-scope'),
			getOrLoadPrecompiledWasmModule('lowerer', '/custom-scope'),
		]);
		assert.ok(m1 instanceof WebAssembly.Module);
		assert.equal(m1, m2);
		assert.equal(requested.length, 1);
		assert.equal(requested[0], '/custom-scope/lowerer.wasm');
		assert.equal(getCachedVdomWasmModules().lowerer, m1);

		const m3 = await getOrLoadPrecompiledWasmModule('lowerer', '/other-scope');
		assert.equal(m3, m1);
		assert.equal(requested.length, 1);
	} finally {
		globalThis.fetch = prevFetch;
		if (prevCache === undefined) {
			delete globalThis[WASM_CACHE_SYMBOL];
		} else {
			globalThis[WASM_CACHE_SYMBOL] = prevCache;
		}
	}
});

test('sendWasmModulesToWorker posts cached modules synchronously and ignores postMessage errors', async () => {
	const prevCache = globalThis[WASM_CACHE_SYMBOL];
	const mod = await WebAssembly.compile(EMPTY_WASM);
	globalThis[WASM_CACHE_SYMBOL] = {
		compiledModules: {
			lowerer: mod,
			scopedCss: mod,
			vdomCore: mod,
		},
		modulePromises: {},
		loadPromise: null,
	};
	try {
		const { sendWasmModulesToWorker } = await loadModule();
		const sent = [];
		sendWasmModulesToWorker(
			{
				postMessage(msg) {
					sent.push(msg);
				},
			},
			'tab-42',
		);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].type, 'STOMP_WASM_MODULES');
		assert.equal(sent[0].tabId, 'tab-42');
		assert.equal(sent[0].lowerer, mod);
		assert.equal(sent[0].scopedCss, mod);
		assert.equal(sent[0].vdomCore, mod);

		assert.doesNotThrow(() => {
			sendWasmModulesToWorker(
				{
					postMessage() {
						throw new Error('worker terminated');
					},
				},
				'tab-99',
			);
		});
	} finally {
		if (prevCache === undefined) {
			delete globalThis[WASM_CACHE_SYMBOL];
		} else {
			globalThis[WASM_CACHE_SYMBOL] = prevCache;
		}
	}
});
