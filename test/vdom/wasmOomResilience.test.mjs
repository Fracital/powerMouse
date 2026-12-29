import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}wasm-oom-resilience-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export {
				isWasmOomError,
				registerWasmOomReclaimer,
				reclaimWasmMemory,
				instantiateWithOomRecovery,
				instantiateSyncWithOomRecovery,
				capRewriteWorkers,
			} from './src/wasm/oom.ts';
			export { WorkerPool } from './src/vdom/WorkerPool.ts';
			export { evictIdleInstances } from './src/wasm/thread.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const {
	isWasmOomError,
	registerWasmOomReclaimer,
	instantiateWithOomRecovery,
	instantiateSyncWithOomRecovery,
	capRewriteWorkers,
	WorkerPool,
} = await import(pathToFileURL(bundlePath).href);

function createMockWorkerFactory() {
	const created = [];
	const terminated = [];
	const workerFactory = (siteKey) => {
		const worker = {
			siteKey,
			postMessage() {},
			terminate() {
				terminated.push(siteKey);
			},
		};
		created.push(worker);
		return worker;
	};
	return { workerFactory, created, terminated };
}

describe('WASM OOM detection and recovery', () => {
	test('isWasmOomError classifies WebAssembly OOM errors accurately', () => {
		assert.equal(
			isWasmOomError(
				new RangeError(
					'WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance',
				),
			),
			true,
		);
		assert.equal(
			isWasmOomError(
				new RangeError('WebAssembly.Memory(): could not allocate memory'),
			),
			true,
		);
		assert.equal(
			isWasmOomError(new Error('Cannot allocate Wasm memory for new instance')),
			true,
		);
		assert.equal(isWasmOomError(new TypeError('Invalid import object')), false);
		assert.equal(isWasmOomError(new SyntaxError('Bad magic word')), false);
		assert.equal(isWasmOomError(null), false);
	});

	test('instantiateWithOomRecovery evicts caches, yields a macrotask, and retries once on OOM', async () => {
		let attempts = 0;
		let localCleanupRan = false;
		let globalReclaimerRan = false;
		const unregister = registerWasmOomReclaimer(() => {
			globalReclaimerRan = true;
		});

		try {
			const result = await instantiateWithOomRecovery(
				async () => {
					attempts++;
					if (attempts === 1) {
						throw new RangeError(
							'WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance',
						);
					}
					return { instance: 'recovered' };
				},
				{
					label: 'test-core',
					onOom: () => {
						localCleanupRan = true;
					},
				},
			);

			assert.deepEqual(result, { instance: 'recovered' });
			assert.equal(attempts, 2);
			assert.equal(localCleanupRan, true);
			assert.equal(globalReclaimerRan, true);
		} finally {
			unregister();
		}
	});

	test('instantiateWithOomRecovery does not retry non-OOM errors', async () => {
		let attempts = 0;
		let cleanupRan = false;
		await assert.rejects(
			() =>
				instantiateWithOomRecovery(
					async () => {
						attempts++;
						throw new TypeError('not an OOM error');
					},
					{
						onOom: () => {
							cleanupRan = true;
						},
					},
				),
			/not an OOM error/,
		);
		assert.equal(attempts, 1);
		assert.equal(cleanupRan, false);
	});

	test('instantiateWithOomRecovery surfaces an actionable RangeError when retry also OOMs', async () => {
		let attempts = 0;
		await assert.rejects(
			() =>
				instantiateWithOomRecovery(
					async () => {
						attempts++;
						throw new RangeError(
							'WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance',
						);
					},
					{ label: 'epoxy' },
				),
			(err) => {
				assert.ok(err instanceof RangeError);
				assert.match(err.message, /WebAssembly OOM \(epoxy\)/);
				assert.match(err.message, /Evicted idle workers/);
				assert.ok(err.cause instanceof RangeError);
				return true;
			},
		);
		assert.equal(attempts, 2);
	});

	test('instantiateSyncWithOomRecovery reclaims and retries once synchronously', () => {
		let attempts = 0;
		let reclaimed = false;
		const unregister = registerWasmOomReclaimer(() => {
			reclaimed = true;
		});
		try {
			const out = instantiateSyncWithOomRecovery(() => {
				attempts++;
				if (attempts === 1) {
					throw new RangeError('WebAssembly.Instance(): Out of memory');
				}
				return 'ok';
			});
			assert.equal(out, 'ok');
			assert.equal(attempts, 2);
			assert.equal(reclaimed, true);
		} finally {
			unregister();
		}
	});
});

describe('WorkerPool idle eviction and OOM integration', () => {
	test('enforces maxIdleWorkers immediately when tabs move to background', () => {
		const { workerFactory, terminated } = createMockWorkerFactory();
		const pool = new WorkerPool({
			maxActiveWorkers: 4,
			maxIdleWorkers: 1,
			freezeAfterMs: 60_000,
			idleEvictMs: 60_000,
			workerFactory,
		});

		const t1 = pool.acquire('t1', 'https://one.test');
		const t2 = pool.acquire('t2', 'https://two.test');
		const t3 = pool.acquire('t3', 'https://three.test');
		assert.equal(pool.activeWorkerCount, 3);

		// First backgrounded worker stays within maxIdleWorkers = 1.
		t1.background();
		assert.equal(pool.idleWorkerCount, 1);
		assert.equal(pool.activeWorkerCount, 3);

		// Second backgrounded worker exceeds maxIdleWorkers = 1, evicting the oldest idle slot.
		t2.background();
		assert.equal(pool.idleWorkerCount, 1);
		assert.equal(pool.activeWorkerCount, 2);
		assert.equal(t1.state, 'FROZEN');
		assert.equal(t2.state, 'BACKGROUND');
		assert.equal(t3.state, 'ACTIVE');
		assert.deepEqual(terminated, ['https://one.test']);

		// Explicit evictIdleWorkers() releases all remaining idle workers while keeping ACTIVE ones.
		const evicted = pool.evictIdleWorkers();
		assert.equal(evicted, 1);
		assert.equal(pool.idleWorkerCount, 0);
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(t2.state, 'FROZEN');
		assert.equal(t3.state, 'ACTIVE');

		pool.dispose();
	});

	test('evicts idle workers automatically after idleEvictMs TTL', async () => {
		const { workerFactory, terminated } = createMockWorkerFactory();
		const pool = new WorkerPool({
			maxActiveWorkers: 2,
			maxIdleWorkers: 2,
			freezeAfterMs: 60_000,
			idleEvictMs: 30,
			workerFactory,
		});

		const t1 = pool.acquire('ttl-1', 'https://ttl.test');
		t1.background();
		assert.equal(t1.state, 'BACKGROUND');
		assert.equal(pool.activeWorkerCount, 1);

		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(t1.state, 'FROZEN');
		assert.equal(pool.activeWorkerCount, 0);
		assert.deepEqual(terminated, ['https://ttl.test']);

		pool.dispose();
	});

	test('instantiateWithOomRecovery triggers live WorkerPool idle eviction before retrying', async () => {
		const { workerFactory, terminated } = createMockWorkerFactory();
		const pool = new WorkerPool({
			maxActiveWorkers: 3,
			maxIdleWorkers: 2,
			freezeAfterMs: 60_000,
			idleEvictMs: 60_000,
			workerFactory,
		});

		const active = pool.acquire('active-tab', 'https://active.test');
		const idle = pool.acquire('idle-tab', 'https://idle.test');
		idle.background();
		assert.equal(pool.activeWorkerCount, 2);
		assert.equal(pool.idleWorkerCount, 1);

		let attempts = 0;
		const res = await instantiateWithOomRecovery(async () => {
			attempts++;
			if (attempts === 1) {
				throw new RangeError(
					'WebAssembly.instantiate(): Out of memory: Cannot allocate Wasm memory for new instance',
				);
			}
			return 'ok-after-evict';
		});

		assert.equal(res, 'ok-after-evict');
		assert.equal(attempts, 2);
		assert.equal(pool.idleWorkerCount, 0);
		assert.equal(pool.activeWorkerCount, 1);
		assert.equal(active.state, 'ACTIVE');
		assert.equal(idle.state, 'FROZEN');
		assert.deepEqual(terminated, ['https://idle.test']);

		pool.dispose();
	});
});

describe('Low-memory RewriteWorkers capping', () => {
	test('caps RewriteWorkers to 1 on <= 2 GB RAM and 2 (or 1 on < 4 cores) on <= 4 GB RAM', () => {
		const nav = globalThis.navigator;
		const origDesc =
			nav && typeof nav === 'object'
				? Object.getOwnPropertyDescriptor(nav, 'hardwareConcurrency')
				: undefined;
		try {
			if (nav && typeof nav === 'object') {
				Object.defineProperty(nav, 'hardwareConcurrency', {
					configurable: true,
					value: 4,
				});
				assert.equal(capRewriteWorkers(6, 4), 2);
				assert.equal(capRewriteWorkers(1, 4), 1);
				Object.defineProperty(nav, 'hardwareConcurrency', {
					configurable: true,
					value: 2,
				});
				assert.equal(capRewriteWorkers(6, 4), 1);
			} else {
				assert.equal(capRewriteWorkers(6, 4), 1);
			}
			assert.equal(capRewriteWorkers(4, 2), 1);
			assert.equal(capRewriteWorkers(2, 0.5), 1);
			assert.equal(capRewriteWorkers(0, 4), 0);
		} finally {
			if (nav && typeof nav === 'object') {
				if (origDesc) {
					Object.defineProperty(nav, 'hardwareConcurrency', origDesc);
				} else {
					delete nav.hardwareConcurrency;
				}
			}
		}
	});

	test('preserves higher counts up to 16 on > 4 GB devices', () => {
		assert.equal(capRewriteWorkers(4, 8), 4);
		assert.equal(capRewriteWorkers(6, 16), 6);
		assert.equal(capRewriteWorkers(24, 16), 16);
		assert.equal(capRewriteWorkers(0, 16), 0);
	});
});
