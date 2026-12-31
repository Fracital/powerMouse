import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `export { WorkerPool } from './src/vdom/WorkerPool.ts';`,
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

const { WorkerPool } = mod;

function makeWorkerFactory() {
	const created = [];
	const factory = () => {
		const rec = {
			posted: [],
			terminated: false,
			onmessage: null,
			onerror: null,
			postMessage(msg) {
				this.posted.push(msg);
			},
			terminate() {
				this.terminated = true;
			},
		};
		created.push(rec);
		return rec;
	};
	return { created, factory };
}

describe('src/vdom/WorkerPool.ts broadcast and evictDeadSlot behavioral', () => {
	test('broadcastToOrigin delivers to matching non-frozen tabs except excludeTabId', () => {
		const { factory } = makeWorkerFactory();
		const pool = new WorkerPool({
			workerFactory: factory,
			maxActiveWorkers: 4,
		});

		pool.acquire('sender', 'https://a.test');
		pool.acquire('recv', 'https://a.test');
		pool.acquire('frozen', 'https://a.test');
		pool.acquire('other', 'https://b.test');
		pool.freeze('frozen');

		const count = pool.broadcastToOrigin(
			'https://a.test',
			'chan1',
			{ hello: 1 },
			'sender',
		);
		assert.equal(count, 1);
	});

	test('evictDeadSlot terminates slot, skips caller listener, notifies siblings, and isolates throws', () => {
		const { created, factory } = makeWorkerFactory();
		const pool = new WorkerPool({
			workerFactory: factory,
			maxActiveWorkers: 4,
		});

		pool.acquire('t1', 'https://site.test');
		pool.acquire('t2', 'https://site.test');
		pool.acquire('t3', 'https://site.test');

		const notified = [];
		pool.addSlotDeathListener('t1', () => notified.push('t1'));
		pool.addSlotDeathListener('t2', () => {
			notified.push('t2');
			throw new Error('listener boom');
		});
		const unsub3 = pool.addSlotDeathListener('t3', () => notified.push('t3'));
		unsub3();

		const boom = new Error('worker hung');
		assert.equal(pool.evictDeadSlot('t1', boom), true);
		assert.equal(created[0].terminated, true);
		assert.deepEqual(notified, ['t2']);
		assert.equal(pool.getTabState('t1'), null);
		assert.equal(pool.getTabState('t2'), null);
		assert.equal(pool.evictDeadSlot('t1', boom), false);
	});
});
