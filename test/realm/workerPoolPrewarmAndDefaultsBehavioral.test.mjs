import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				WorkerPool,
				defaultMaxWorkers,
				defaultMaxIdleWorkers,
			} from './src/vdom/WorkerPool.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { WorkerPool, defaultMaxWorkers, defaultMaxIdleWorkers } = mod;

describe('src/vdom/WorkerPool.ts prewarm and default bounds behavioral', () => {
	test('defaultMaxWorkers and defaultMaxIdleWorkers return bounded positive integers', () => {
		const maxW = defaultMaxWorkers();
		const maxIdle = defaultMaxIdleWorkers();
		assert.equal(Number.isInteger(maxW), true);
		assert.equal(maxW >= 1 && maxW <= 32, true);
		assert.equal(Number.isInteger(maxIdle), true);
		assert.equal(maxIdle >= 2 && maxIdle <= 4, true);
	});

	test('prewarm clamps to maxActiveWorkers, reuses standby workers, and tracks counts', () => {
		let spawned = 0;
		const pool = new WorkerPool({
			maxActiveWorkers: 2,
			workerFactory: () => {
				spawned += 1;
				return {
					postMessage() {},
					terminate() {},
				};
			},
		});

		assert.equal(pool.prewarm(0), 0);
		assert.equal(pool.prewarm(5), 2);
		assert.equal(spawned, 2);

		pool.acquire('a', 'https://a.test');
		pool.acquire('b', 'https://b.test');
		assert.equal(spawned, 2);
		assert.equal(pool.idleWorkerCount, 0);

		const link = pool.connectTabs('a', 'b');
		assert.equal(pool.activeChannelCount, 1);
		pool.disconnectChannel(link.channelId);
		assert.equal(pool.activeChannelCount, 0);

		pool.background('a');
		assert.equal(pool.idleWorkerCount, 1);

		pool.dispose();
		assert.equal(pool.prewarm(1), 0);
	});
});
