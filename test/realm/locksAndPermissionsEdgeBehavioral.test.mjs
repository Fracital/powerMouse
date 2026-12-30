import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w353-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const idb = await import(pathToFileURL(out).href);
	return {
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualPermissions query, setPermission change events, and origin isolation', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const pA = new idb.VirtualPermissions('https://perm-a.example');
		const pB = new idb.VirtualPermissions('https://perm-b.example');

		const st = await pA.query({ name: 'geolocation' });
		assert.equal(st.name, 'geolocation');
		const changes = [];
		st.addEventListener('change', () => changes.push(st.state));

		pA.setPermission('geolocation', 'granted');
		pA.setPermission('geolocation', 'granted'); // no duplicate event
		pA.setPermission('geolocation', 'denied');
		assert.deepEqual(changes, ['granted', 'denied']);

		const stB = await pB.query({ name: 'geolocation' });
		assert.notEqual(stB.state, 'denied');

		await assert.rejects(() => pA.query(null), TypeError);
	} finally {
		await cleanup();
	}
});

test('VirtualLockManager exclusive/shared, ifAvailable, query, and release on throw', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const reg = new idb.LockOriginRegistry();
		const lm = new idb.VirtualLockManager('https://lock.example', reg);

		await assert.rejects(
			() => lm.request('-reserved', async () => 1),
			(err) => err.name === 'NotSupportedError',
		);

		const order = [];
		let releaseFirst;
		const firstHeld = new Promise((resolve) => {
			releaseFirst = resolve;
		});

		const p1 = lm.request('res', async (lock) => {
			order.push(['start-1', lock.mode]);
			await firstHeld;
			order.push(['end-1']);
			return 'ok-1';
		});

		// wait until lock is held
		await new Promise((r) => queueMicrotask(r));

		const skipped = await lm.request(
			'res',
			{ ifAvailable: true },
			async (lock) => lock,
		);
		assert.equal(skipped, null);

		const p2 = lm.request('res', async () => {
			order.push(['start-2']);
			throw new Error('boom');
		});

		const p3 = lm.request('res', async () => {
			order.push(['start-3']);
			return 'ok-3';
		});

		const snap = await lm.query();
		assert.equal(snap.held.length, 1);
		assert.equal(snap.pending.length, 2);

		releaseFirst();
		assert.equal(await p1, 'ok-1');
		await assert.rejects(() => p2, /boom/);
		assert.equal(await p3, 'ok-3');

		assert.deepEqual(order, [
			['start-1', 'exclusive'],
			['end-1'],
			['start-2'],
			['start-3'],
		]);

		const after = await lm.query();
		assert.equal(after.held.length, 0);
		assert.equal(after.pending.length, 0);
	} finally {
		await cleanup();
	}
});
