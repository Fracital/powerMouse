import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				WorkerPool,
				extractSchemefulSite,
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

const { WorkerPool, extractSchemefulSite } = mod;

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

describe('src/vdom/WorkerPool.ts behavioral', () => {
	test('extractSchemefulSite handles multi-part suffixes, subdomains, IPs, and localhost', () => {
		assert.equal(
			extractSchemefulSite('https://a.b.example.co.uk/path'),
			'https://example.co.uk',
		);
		assert.equal(
			extractSchemefulSite('https://sub.example.com:8443/x'),
			'https://example.com',
		);
		assert.equal(
			extractSchemefulSite('http://127.0.0.1:8080/'),
			'http://127.0.0.1',
		);
		assert.equal(
			extractSchemefulSite('http://localhost:3000/'),
			'http://localhost',
		);
	});

	test('WorkerPool acquires, transitions ACTIVE/BACKGROUND/FROZEN/DISPOSED, and isolates ad tabs', () => {
		const { created, factory } = makeWorkerFactory();
		const pool = new WorkerPool({
			workerFactory: factory,
			maxActiveWorkers: 4,
			maxIdleWorkers: 1,
			freezeAfterMs: 60_000,
			idleEvictMs: 60_000,
		});

		const t1 = pool.acquire('t1', 'https://app.example.com/a');
		assert.equal(pool.getTabState(t1.tabId), 'ACTIVE');
		assert.equal(pool.getSlotTabCount(t1.tabId), 1);

		const t2 = pool.acquire('t2', 'https://cdn.example.com/b');
		assert.equal(pool.getSlotTabCount(t1.tabId), 2);
		assert.equal(created.length, 1);

		const ad = pool.acquire('ad1', 'https://ads.example.com/slot', {
			isolation: 'ad',
		});
		assert.equal(pool.getSlotTabCount(ad.tabId), 1);
		assert.equal(created.length, 2);

		pool.background(t1.tabId);
		assert.equal(pool.getTabState(t1.tabId), 'BACKGROUND');
		pool.freeze(t1.tabId);
		assert.equal(pool.getTabState(t1.tabId), 'FROZEN');
		pool.activate(t1.tabId);
		assert.equal(pool.getTabState(t1.tabId), 'ACTIVE');

		pool.release(t1.tabId);
		assert.equal(pool.getTabState(t1.tabId), null);
		pool.release(t2.tabId);
		pool.release(ad.tabId);
		const evicted = pool.evictIdleWorkers(0);
		assert.equal(evicted >= 0, true);
	});
});
