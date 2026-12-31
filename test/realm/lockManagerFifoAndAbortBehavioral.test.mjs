import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w564-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualLockManager enforces FIFO fairness, origin isolation, validation, and abort cleanup', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const registry = new mod.LockOriginRegistry();
		const mA = new mod.VirtualLockManager('https://a.example', {
			registry,
			clientId: 'cA',
		});
		const mB = new mod.VirtualLockManager('https://b.example', {
			registry,
			clientId: 'cB',
		});

		await assert.rejects(() => mA.request('res', null), TypeError);
		await assert.rejects(
			() => mA.request('-reserved', () => {}),
			(e) => e.name === 'NotSupportedError',
		);

		const order = [];
		let releaseFirst;
		const p1 = mA.request('res', async (lock) => {
			order.push(['first', lock.mode]);
			await new Promise((r) => {
				releaseFirst = r;
			});
		});

		// Origin B is isolated and acquires 'res' immediately.
		await mB.request('res', (lock) => {
			assert.equal(lock.name, 'res');
			assert.equal(lock.mode, 'exclusive');
			order.push(['other-origin', lock.mode]);
		});

		// Aborting a queued exclusive waiter rejects it and lets later shared waiters run.
		const ac = new AbortController();
		const pAborted = mA.request(
			'res',
			{ mode: 'exclusive', signal: ac.signal },
			() => {
				order.push(['aborted', 'exclusive']);
			},
		);
		const pShared = mA.request('res', { mode: 'shared' }, (lock) => {
			order.push(['shared', lock.mode]);
		});

		ac.abort();
		await assert.rejects(() => pAborted);

		releaseFirst();
		await Promise.all([p1, pShared]);

		assert.deepEqual(order, [
			['first', 'exclusive'],
			['other-origin', 'exclusive'],
			['shared', 'shared'],
		]);
	} finally {
		await cleanup();
	}
});
