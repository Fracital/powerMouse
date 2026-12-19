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
let wasmMod;
let poolMod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-w19-prewarm-pool-'));
	const wasmOut = join(tempDir, 'wasmModules.mjs');
	const poolOut = join(tempDir, 'workerPool.mjs');

	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/vdom/wasmModules.ts')],
			outfile: wasmOut,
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

	wasmMod = await import(pathToFileURL(wasmOut).href);
	poolMod = await import(pathToFileURL(poolOut).href);
});

after(() => {
	delete globalThis[WASM_CACHE_SYMBOL];
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

function createFakeWorker(label) {
	const state = {
		label,
		terminated: 0,
		messages: [],
	};
	return {
		state,
		postMessage(message) {
			state.messages.push(message);
		},
		terminate() {
			state.terminated++;
		},
	};
}

describe('prewarmVdomWasmModules', () => {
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

	test('guards safely when fetch is missing and does not poison cache', async () => {
		globalThis.fetch = undefined;

		const emptyResult = await wasmMod.prewarmVdomWasmModules('/stomp/');
		assert.deepEqual(emptyResult, {});
		assert.equal(globalThis[WASM_CACHE_SYMBOL].loadPromise, null);

		// Once fetch is restored, prewarmVdomWasmModules fetches and compiles normally.
		const fetchedUrls = [];
		globalThis.fetch = async (url) => {
			fetchedUrls.push(String(url));
			return new Response(EMPTY_WASM_BYTES, {
				status: 200,
				headers: { 'content-type': 'application/wasm' },
			});
		};
		WebAssembly.compileStreaming = undefined;

		const mods = await wasmMod.prewarmVdomWasmModules('/stomp/');
		assert.ok(mods.lowerer instanceof WebAssembly.Module);
		assert.ok(mods.scopedCss instanceof WebAssembly.Module);
		assert.ok(mods.vdomCore instanceof WebAssembly.Module);
		assert.deepEqual(fetchedUrls.sort(), [
			'/stomp/lowerer.wasm',
			'/stomp/scopedCss.wasm',
			'/stomp/vdomCore.wasm',
		]);
	});

	test('loads all three wasm modules in parallel and reuses cache on subsequent loads', async () => {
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

		const warmed = await wasmMod.prewarmVdomWasmModules('/custom/');
		assert.equal(maxInFlight, 3, 'all 3 wasm fetches should run in parallel');
		assert.equal(fetchedUrls.length, 3);
		assert.ok(warmed.lowerer instanceof WebAssembly.Module);
		assert.ok(warmed.scopedCss instanceof WebAssembly.Module);
		assert.ok(warmed.vdomCore instanceof WebAssembly.Module);

		// Subsequent loadPrecompiledVdomWasmModules reuses the exact cached modules with 0 fetches.
		const loaded = await wasmMod.loadPrecompiledVdomWasmModules('/custom/');
		assert.equal(fetchedUrls.length, 3);
		assert.equal(loaded.lowerer, warmed.lowerer);
		assert.equal(loaded.scopedCss, warmed.scopedCss);
		assert.equal(loaded.vdomCore, warmed.vdomCore);
	});
});

describe('WorkerPool standby prewarm', () => {
	test('acquire() claims a prewarmed standby worker with zero new spawns (1 frame = 1 worker)', () => {
		const created = [];
		const pool = new poolMod.WorkerPool({
			maxActiveWorkers: 4,
			freezeAfterMs: 0,
			workerFactory: (siteKey) => {
				const w = createFakeWorker(`${siteKey}#${created.length + 1}`);
				created.push(w);
				return w;
			},
		});

		const spawned = pool.prewarm(1);
		assert.equal(spawned, 1);
		assert.equal(created.length, 1);
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(pool.activeWorkerCount, 0);
		assert.equal(pool.getStats().standbyWorkers, 1);
		assert.equal(pool.getStats().spawnedWorkerCount, 1);

		const tab1 = pool.acquire('tab-1', 'https://example.com');
		assert.equal(created.length, 1, 'acquire() must claim standby worker');
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(pool.getWorker('tab-1'), created[0]);
		assert.equal(pool.getStats().spawnedWorkerCount, 1);

		// Second cross-site tab spawns its own dedicated worker (1 frame = 1 worker).
		const tab2 = pool.acquire('tab-2', 'https://other.example');
		assert.equal(created.length, 2);
		assert.notEqual(pool.getWorker('tab-1'), pool.getWorker('tab-2'));
		assert.equal(pool.getStats().spawnedWorkerCount, 2);

		tab1.dispose();
		tab2.dispose();
		pool.dispose();
	});

	test('respects maxActiveWorkers bound and ignores invalid/disposed prewarm calls', () => {
		let spawnCalls = 0;
		const pool = new poolMod.WorkerPool({
			maxActiveWorkers: 2,
			freezeAfterMs: 0,
			workerFactory: (siteKey) => {
				spawnCalls++;
				return createFakeWorker(siteKey);
			},
		});

		assert.equal(pool.prewarm(0), 0);
		assert.equal(pool.prewarm(-3), 0);
		assert.equal(pool.prewarm(5), 2);
		assert.equal(spawnCalls, 2);
		assert.equal(pool.standbyWorkerCount, 2);

		// Pool is already at maxActiveWorkers including standby workers.
		assert.equal(pool.prewarm(1), 0);
		assert.equal(spawnCalls, 2);

		// Claiming one leaves 1 active + 1 standby = 2 (still at cap).
		pool.acquire('tab-a', 'https://a.example');
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(pool.standbyWorkerCount, 1);
		assert.equal(pool.prewarm(1), 0);
		assert.equal(spawnCalls, 2);

		pool.dispose();
		assert.equal(pool.prewarm(1), 0);
		assert.equal(spawnCalls, 2);
	});

	test('dispose() terminates all standby workers cleanly without leaks', () => {
		const created = [];
		const pool = new poolMod.WorkerPool({
			maxActiveWorkers: 3,
			freezeAfterMs: 0,
			workerFactory: (siteKey) => {
				const w = createFakeWorker(siteKey);
				created.push(w);
				return w;
			},
		});

		assert.equal(pool.prewarm(2), 2);
		assert.equal(pool.standbyWorkerCount, 2);

		pool.dispose();
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(pool.getStats().standbyWorkers, 0);
		assert.equal(pool.getStats().spawnedWorkerCount, 2);
		assert.equal(pool.getStats().terminatedWorkerCount, 2);
		assert.equal(created[0].state.terminated, 1);
		assert.equal(created[1].state.terminated, 1);
	});

	test('evictIdleWorkers(0) terminates standby workers under OOM pressure', () => {
		const created = [];
		const pool = new poolMod.WorkerPool({
			maxActiveWorkers: 2,
			freezeAfterMs: 0,
			workerFactory: (siteKey) => {
				const w = createFakeWorker(siteKey);
				created.push(w);
				return w;
			},
		});

		pool.prewarm(1);
		assert.equal(pool.standbyWorkerCount, 1);

		const evicted = pool.evictIdleWorkers(0);
		assert.equal(evicted, 1);
		assert.equal(pool.standbyWorkerCount, 0);
		assert.equal(created[0].state.terminated, 1);
		assert.equal(pool.getStats().terminatedWorkerCount, 1);

		pool.dispose();
	});
});

describe('demo/public/pm/main.js shadow prewarm hook', () => {
	test('defines and invokes prewarmShadowRuntime(controller) during boot', () => {
		const src = readFileSync(resolve('demo/public/pm/main.js'), 'utf8');
		assert.match(src, /function prewarmShadowRuntime\(ctrl\)/);
		assert.match(src, /prewarmVdomWasmModules/);
		assert.match(src, /prewarmShadowPool/);
		assert.match(src, /prewarmShadowRuntime\(controller\);/);
	});
});
