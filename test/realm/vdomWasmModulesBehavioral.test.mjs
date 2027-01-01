import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const EMPTY_WASM = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);

async function loadWasmModules() {
	const initedScoped = [];
	const initedVdom = [];
	const brotliCalls = [];

	const res = await esbuild.build({
		entryPoints: [path.join(ROOT, 'src/vdom/wasmModules.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-wasm-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/edgeBundleWire$/ }, () => ({
						path: 'edgeBundleWire',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/scopedCssWasm$/ }, () => ({
						path: 'scopedCssWasm',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/vdomCoreWasm$/ }, () => ({
						path: 'vdomCoreWasm',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'edgeBundleWire') {
							return {
								contents:
									'export function initBrotliDecWasmAsync(u) { globalThis.__brotliCalls.push(u); return Promise.resolve(); }',
								loader: 'js',
							};
						}
						if (args.path === 'scopedCssWasm') {
							return {
								contents:
									'export function initScopedCssWasm(m) { globalThis.__initedScoped.push(m); }',
								loader: 'js',
							};
						}
						return {
							contents:
								'export function initVdomCoreWasm(m) { globalThis.__initedVdom.push(m); }',
							loader: 'js',
						};
					});
				},
			},
		],
	});

	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	const prevBrotli = globalThis.__brotliCalls;
	const prevScoped = globalThis.__initedScoped;
	const prevVdom = globalThis.__initedVdom;
	globalThis.__brotliCalls = brotliCalls;
	globalThis.__initedScoped = initedScoped;
	globalThis.__initedVdom = initedVdom;
	try {
		fn(mod.exports, require, mod);
	} finally {
		if (prevBrotli === undefined) delete globalThis.__brotliCalls;
		else globalThis.__brotliCalls = prevBrotli;
		if (prevScoped === undefined) delete globalThis.__initedScoped;
		else globalThis.__initedScoped = prevScoped;
		if (prevVdom === undefined) delete globalThis.__initedVdom;
		else globalThis.__initedVdom = prevVdom;
	}
	return {
		api: mod.exports,
		initedScoped,
		initedVdom,
		brotliCalls,
	};
}

function withFreshCache(fn) {
	const sym = Symbol.for('stomp.vdomWasmModules');
	const prevCache = globalThis[sym];
	const prevFetch = globalThis.fetch;
	const prevCompileStreaming = WebAssembly.compileStreaming;
	delete globalThis[sym];
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			if (prevCache === undefined) delete globalThis[sym];
			else globalThis[sym] = prevCache;
			globalThis.fetch = prevFetch;
			WebAssembly.compileStreaming = prevCompileStreaming;
		});
}

test('wasmModules caches compiled modules, deduplicates in-flight loads, and falls back from compileStreaming', async () => {
	await withFreshCache(async () => {
		const { api, initedScoped, initedVdom } = await loadWasmModules();
		const prevScoped = globalThis.__initedScoped;
		const prevVdom = globalThis.__initedVdom;
		globalThis.__initedScoped = initedScoped;
		globalThis.__initedVdom = initedVdom;

		const fetched = [];
		let cancelled = 0;
		WebAssembly.compileStreaming = async () => {
			throw new TypeError('unsupported MIME');
		};
		globalThis.fetch = async (url) => {
			fetched.push(url);
			if (url === '/custom/lowerer.wasm') {
				return {
					ok: false,
					body: {
						cancel: async () => {
							cancelled++;
						},
					},
				};
			}
			return new Response(EMPTY_WASM, {
				status: 200,
				headers: { 'content-type': 'application/octet-stream' },
			});
		};

		try {
			const [a, b] = await Promise.all([
				api.getOrLoadPrecompiledWasmModule('lowerer', '/custom'),
				api.getOrLoadPrecompiledWasmModule('lowerer', '/custom'),
			]);
			assert.ok(a instanceof WebAssembly.Module);
			assert.equal(a, b);
			assert.equal(cancelled, 1);
			assert.deepEqual(fetched, [
				'/custom/lowerer.wasm',
				'/runtime/lowerer.wasm',
			]);

			const all = await api.loadPrecompiledVdomWasmModules('/custom/');
			assert.equal(all.lowerer, a);
			assert.ok(all.scopedCss instanceof WebAssembly.Module);
			assert.ok(all.vdomCore instanceof WebAssembly.Module);
			assert.equal(initedScoped.length, 1);
			assert.equal(initedVdom.length, 1);

			const cached = api.getCachedVdomWasmModules();
			assert.equal(cached.lowerer, a);

			const posted = [];
			api.sendWasmModulesToWorker(
				{ postMessage: (msg) => posted.push(msg) },
				'tab-1',
				'/custom/',
			);
			assert.equal(posted.length, 1);
			assert.equal(posted[0].type, 'STOMP_WASM_MODULES');
			assert.equal(posted[0].tabId, 'tab-1');
			assert.equal(posted[0].lowerer, a);
			assert.equal(posted[0].scopedCss, all.scopedCss);
			assert.equal(posted[0].vdomCore, all.vdomCore);
		} finally {
			if (prevScoped === undefined) delete globalThis.__initedScoped;
			else globalThis.__initedScoped = prevScoped;
			if (prevVdom === undefined) delete globalThis.__initedVdom;
			else globalThis.__initedVdom = prevVdom;
		}
	});
});

test('wasmModules clears failed promises for retry and prewarm returns cached object without fetch', async () => {
	await withFreshCache(async () => {
		const { api, brotliCalls } = await loadWasmModules();
		const prevBrotli = globalThis.__brotliCalls;
		globalThis.__brotliCalls = brotliCalls;
		try {
			globalThis.fetch = undefined;
			const empty = await api.prewarmVdomWasmModules('/scope');
			assert.deepEqual(empty, {});
			assert.equal(brotliCalls.length, 0);

			let calls = 0;
			globalThis.fetch = async () => {
				calls++;
				return { ok: false, body: null };
			};
			const miss = await api.getOrLoadPrecompiledWasmModule('vdomCore', '/s');
			assert.equal(miss, undefined);
			assert.ok(calls >= 2);

			globalThis.fetch = async () =>
				new Response(EMPTY_WASM, {
					status: 200,
					headers: { 'content-type': 'application/wasm' },
				});
			const hit = await api.getOrLoadPrecompiledWasmModule('vdomCore', '/s');
			assert.ok(hit instanceof WebAssembly.Module);
		} finally {
			if (prevBrotli === undefined) delete globalThis.__brotliCalls;
			else globalThis.__brotliCalls = prevBrotli;
		}
	});
});
