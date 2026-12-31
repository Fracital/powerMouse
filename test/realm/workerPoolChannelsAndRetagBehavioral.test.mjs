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
			postMessage(msg, transfer) {
				this.posted.push({ msg, transfer });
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

describe('src/vdom/WorkerPool.ts retag and channel behavioral', () => {
	test('retagVirginTab succeeds on solo tab, refuses collision, and refuses shared slot', () => {
		const { factory } = makeWorkerFactory();
		const pool = new WorkerPool({
			workerFactory: factory,
			maxActiveWorkers: 4,
		});

		pool.acquire('t1', 'https://a.test');
		assert.equal(pool.retagVirginTab('t1', 'https://b.test'), true);

		pool.acquire('t2', 'https://c.test');
		assert.equal(pool.retagVirginTab('t2', 'https://b.test'), false);

		pool.acquire('t3', 'https://b.test');
		assert.equal(pool.retagVirginTab('t1', 'https://d.test'), false);
		assert.equal(pool.retagVirginTab('missing', 'https://e.test'), false);
	});

	test('connectTabs posts PORT_CONNECT frames and disconnectChannel closes cleanly', () => {
		const { created, factory } = makeWorkerFactory();
		const pool = new WorkerPool({
			workerFactory: factory,
			maxActiveWorkers: 4,
		});

		pool.acquire('a', 'https://a.test');
		pool.acquire('b', 'https://b.test');
		const link = pool.connectTabs('a', 'b');
		assert.ok(link.channelId.startsWith('ch-'));
		assert.equal(created[0].posted.length, 1);
		assert.equal(created[1].posted.length, 1);

		assert.throws(() => pool.connectTabs('a', 'missing'), /does not exist/);

		pool.disconnectChannel(link.channelId);
		pool.disconnectChannel(link.channelId);
		pool.release('a');
		pool.release('b');
	});
});
