import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-ctrl-sitepool-runs-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outPool = join(outDir, 'sitePool.mjs');
	const outRuns = join(outDir, 'siteRuns.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/controller/sitePool.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outPool,
		}),
		esbuild.build({
			entryPoints: ['src/controller/siteRuns.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'es2022',
			outfile: outRuns,
		}),
	]);
	const [pool, runs] = await Promise.all([
		import(pathToFileURL(outPool).href),
		import(pathToFileURL(outRuns).href),
	]);
	return {
		pool,
		runs,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('controller sitePool and siteRuns behavioral', async () => {
	const { pool, runs, cleanup } = await loadModules();
	try {
		// poolOrigins validation and deduplication
		assert.deepEqual(
			pool.poolOrigins(
				{
					origins: [
						'https://s1.example:8443/path',
						'https://s1.example:8443',
						'http://s2.example:8080',
					],
				},
				'https://host.example',
			),
			['https://s1.example:8443', 'http://s2.example:8080'],
		);
		assert.throws(
			() =>
				pool.poolOrigins(
					{ origins: ['ftp://s1.example'] },
					'https://host.example',
				),
			TypeError,
		);
		assert.throws(
			() =>
				pool.poolOrigins(
					{ origins: ['https://host.example'] },
					'https://host.example',
				),
			TypeError,
		);
		assert.throws(
			() => pool.poolOrigins({ origins: [] }, 'https://host.example'),
			TypeError,
		);

		// SiteSlots in-memory assignment (no IndexedDB)
		const memStore = new Map();
		const fakeStorage = {
			getItem: (k) => memStore.get(k) ?? null,
			setItem: (k, v) => memStore.set(k, v),
			removeItem: (k) => memStore.delete(k),
		};
		const slots = new pool.SiteSlots(
			['https://slot1.test', 'https://slot2.test'],
			fakeStorage,
			Promise.resolve(null),
		);
		const sA = await slots.originOf('a.test');
		const sB = await slots.originOf('b.test');
		assert.equal(sA, 'https://slot1.test');
		assert.equal(sB, 'https://slot2.test');
		assert.equal(slots.usedHere('https://slot1.test'), true);
		assert.equal(slots.last(), 'https://slot2.test');
		// Same site keeps its slot
		assert.equal(await slots.originOf('a.test'), 'https://slot1.test');
		// Pool full: avoids `from` slot when choosing for a new site
		const sC = await slots.originOf('c.test', 'https://slot1.test');
		assert.equal(sC, 'https://slot2.test');
		assert.equal(
			await slots.next(new Set(['https://slot1.test', 'https://slot2.test'])),
			null,
		);

		// SiteRuns: report, origin, can, typed, reload, stop
		const asked = [];
		const changes = [];
		const sr = new runs.SiteRuns({
			home: 'https://home.test',
			others: () => [],
			changed: () => changes.push(1),
			window: () => null,
			address: async (url, origin) => `${origin}/r/${encodeURIComponent(url)}`,
			nextReport: () => Promise.resolve(),
			ask: async (origin, run, op) => {
				asked.push({ origin, run, op });
				if (op.kind === 'sync') {
					return {
						done: true,
						state: {
							index: 1,
							skips: [false, false],
							exact: true,
							touched: 1,
							undecided: false,
						},
					};
				}
				if (op.kind === 'reload') return { done: true };
				return { done: true };
			},
		});

		assert.equal(sr.origin, undefined);
		assert.equal(sr.can('back'), false);
		assert.equal(await sr.reload(), null);

		let delivered = 0;
		sr.report(
			'https://slot1.test',
			{ url: 'https://a.test/1', canGoBack: false, canGoForward: false },
			'navigate',
			() => {
				delivered++;
			},
			[1, 2],
		);
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(delivered, 1);
		assert.equal(sr.origin, 'https://slot1.test');
		assert.equal(sr.can('back'), true);
		assert.equal(sr.can('forward'), false);
		assert.ok(
			asked.some(
				(a) => a.origin === 'https://slot1.test' && a.op.kind === 'sync',
			),
		);

		await sr.typed('https://slot1.test');
		assert.ok(
			asked.some(
				(a) => a.origin === 'https://slot1.test' && a.op.kind === 'typed',
			),
		);

		assert.equal(await sr.reload(true), true);
		assert.ok(
			asked.some(
				(a) =>
					a.origin === 'https://slot1.test' &&
					a.op.kind === 'reload' &&
					a.op.hard === true,
			),
		);

		await sr.stop('https://slot2.test/nav');
		assert.ok(
			asked.some(
				(a) =>
					a.origin === 'https://slot2.test' &&
					a.op.kind === 'stop' &&
					a.op.routed === 'https://slot2.test/nav',
			),
		);
	} finally {
		cleanup();
	}
});
