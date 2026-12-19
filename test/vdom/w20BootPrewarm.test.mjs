import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

// Minimal valid WebAssembly module (magic + version header only).
const EMPTY_WASM_BYTES = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
]);
const WASM_CACHE_SYMBOL = Symbol.for('stomp.vdomWasmModules');

let tempDir;
let vdomIndexMod;
let poolMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w20-boot-prewarm-'));
	const vdomOut = join(tempDir, 'vdomIndex.mjs');
	const poolOut = join(tempDir, 'workerPool.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/vdom/index.ts')],
			outfile: vdomOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/vdom/WorkerPool.ts')],
			outfile: poolOut,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
		}),
	]);

	vdomIndexMod = await import(pathToFileURL(vdomOut).href);
	poolMod = await import(pathToFileURL(poolOut).href);
});

after(() => {
	delete globalThis[WASM_CACHE_SYMBOL];
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function createFakeWorker(url) {
	const state = {
		url,
		terminated: 0,
		messages: [],
		listeners: new Map(),
	};
	return {
		state,
		postMessage(message) {
			state.messages.push(message);
		},
		addEventListener(type, fn) {
			const list = state.listeners.get(type) ?? [];
			list.push(fn);
			state.listeners.set(type, list);
		},
		removeEventListener(type, fn) {
			const list = state.listeners.get(type) ?? [];
			state.listeners.set(
				type,
				list.filter((item) => item !== fn),
			);
		},
		terminate() {
			state.terminated++;
		},
	};
}

describe('w20 boot prewarm wiring', () => {
	const origFetch = globalThis.fetch;
	const origCompileStreaming = WebAssembly.compileStreaming;

	beforeEach(() => {
		delete globalThis[WASM_CACHE_SYMBOL];
		globalThis.fetch = origFetch;
		if (origCompileStreaming) {
			WebAssembly.compileStreaming = origCompileStreaming;
		}
	});

	after(() => {
		globalThis.fetch = origFetch;
		if (origCompileStreaming) {
			WebAssembly.compileStreaming = origCompileStreaming;
		}
	});

	test('src/vdom/index.ts exports prewarmVdomWasmModules', () => {
		assert.equal(typeof vdomIndexMod.prewarmVdomWasmModules, 'function');
	});

	test('prewarmVdomWasmModules compiles all three WASM modules in parallel', async () => {
		const fetchedUrls = [];
		let inFlight = 0;
		let maxInFlight = 0;

		globalThis.fetch = async (url) => {
			fetchedUrls.push(String(url));
			inFlight++;
			if (inFlight > maxInFlight) maxInFlight = inFlight;
			await new Promise((r) => setTimeout(r, 10));
			inFlight--;
			return new Response(EMPTY_WASM_BYTES, {
				status: 200,
				headers: { 'content-type': 'application/wasm' },
			});
		};
		WebAssembly.compileStreaming = undefined;

		const mods = await vdomIndexMod.prewarmVdomWasmModules('/stomp/');
		assert.equal(maxInFlight, 3);
		assert.deepEqual(fetchedUrls.sort(), [
			'/stomp/lowerer.wasm',
			'/stomp/scopedCss.wasm',
			'/stomp/vdomCore.wasm',
		]);
		assert.ok(mods.lowerer instanceof WebAssembly.Module);
		assert.ok(mods.scopedCss instanceof WebAssembly.Module);
		assert.ok(mods.vdomCore instanceof WebAssembly.Module);
	});

	test('StompController.prewarmShadowPool is wired to WASM prewarm, WorkerPool.prewarm, and close/dispose', () => {
		const src = readFileSync(resolve('src/controller/index.ts'), 'utf8');
		assert.match(
			src,
			/import\s*\{\s*prewarmVdomWasmModules\s*\}\s*from\s*'\.\.\/vdom\/wasmModules';/,
		);
		assert.match(src, /prewarmShadowPool\(count\s*=\s*1\):\s*number\s*\{/);
		assert.match(src, /void prewarmVdomWasmModules\(this\.config\.scope\);/);
		assert.match(src, /return this\.#shadowPool\.prewarm\(count\);/);
		assert.match(src, /this\.#shadowPool\.dispose\(\);/);
		assert.match(src, /this\.#shadowPool = null;/);
	});

	test('prewarmed shared WorkerPool lets the first createShadowFrame claim the standby worker with 0 new spawns', () => {
		const spawned = [];
		const pool = new poolMod.WorkerPool({
			maxActiveWorkers: 4,
			freezeAfterMs: 0,
			workerFactory: (url) => {
				const w = createFakeWorker(url);
				spawned.push(w);
				return w;
			},
		});

		const prewarmed = pool.prewarm(1);
		assert.equal(prewarmed, 1);
		assert.equal(spawned.length, 1);
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(pool.activeWorkerCount, 0);

		const handle = pool.acquire('frame-1', 'https://example.com');
		assert.equal(
			spawned.length,
			1,
			'first frame must reuse the standby worker with 0 new spawns',
		);
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(pool.getWorker('frame-1'), spawned[0]);

		handle.dispose();
		pool.dispose();
		assert.equal(spawned[0].state.terminated, 1);
	});

	test('demo/public/pm/main.js prewarms WASM early in boot() and calls prewarmShadowRuntime(controller)', () => {
		const src = readFileSync(resolve('demo/public/pm/main.js'), 'utf8');
		assert.match(src, /function prewarmShadowWasm\(scope\)/);
		assert.match(src, /function prewarmShadowRuntime\(ctrl\)/);
		assert.match(src, /prewarmShadowWasm\(DIRECTORY\);/);
		assert.match(src, /ctrl\.prewarmShadowPool\((?:1|standbyCount)\);/);
		assert.match(src, /prewarmShadowRuntime\(controller\);/);

		const bootIdx = src.indexOf('async function boot()');
		const beginTorIdx = src.indexOf('await beginTorSession();', bootIdx);
		const earlyWasmIdx = src.indexOf('prewarmShadowWasm(DIRECTORY);', bootIdx);
		assert.ok(bootIdx !== -1 && beginTorIdx !== -1 && earlyWasmIdx !== -1);
		assert.ok(
			earlyWasmIdx < beginTorIdx,
			'prewarmShadowWasm(DIRECTORY) must run before awaiting controller/Tor boot',
		);
	});
});
