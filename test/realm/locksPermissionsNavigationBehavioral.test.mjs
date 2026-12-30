import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-locks-nav-beh-'));
	const idbOut = path.join(dir, 'idb.mjs');
	const wpOut = path.join(dir, 'wp.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
	]);
	const [idb, wp] = await Promise.all([
		import(pathToFileURL(idbOut).href),
		import(pathToFileURL(wpOut).href),
	]);
	return {
		idb,
		wp,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualLockManager serializes exclusive locks and supports ifAvailable', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const locks = new idb.VirtualLockManager('https://app.example');
		const order = [];
		let releaseFirst;
		const firstHeld = new Promise((r) => {
			releaseFirst = r;
		});
		const p1 = locks.request('res', async (lock) => {
			order.push(`start:${lock.name}`);
			await firstHeld;
			order.push('end:res');
		});
		const p2 = locks.request('res', { ifAvailable: true }, async (lock) => {
			order.push(lock === null ? 'busy' : 'acquired');
		});
		await p2;
		assert.deepEqual(order, ['start:res', 'busy']);
		releaseFirst();
		await p1;
		assert.deepEqual(order, ['start:res', 'busy', 'end:res']);
	} finally {
		await cleanup();
	}
});

test('VirtualPermissions updates state and VirtualNavigation navigates and clones state', async () => {
	const { idb, wp, cleanup } = await loadModules();
	try {
		const perms = new idb.VirtualPermissions('https://app.example', {
			initialStates: { camera: 'prompt' },
		});
		const status = await perms.query({ name: 'camera' });
		assert.equal(status.state, 'prompt');
		let changed = 0;
		status.addEventListener('change', () => {
			changed += 1;
		});
		perms.setPermission('camera', 'granted');
		assert.equal(status.state, 'granted');
		assert.equal(changed, 1);

		const nav = new idb.VirtualNavigation('https://app.example/start');
		await nav.navigate('/next', { state: { step: 2 } }).finished;
		assert.equal(nav.currentEntry.url, 'https://app.example/next');
		assert.deepEqual(nav.currentEntry.getState(), { step: 2 });

		const ex = new wp.VirtualDOMException('boom', 'InvalidStateError');
		assert.equal(ex.name, 'InvalidStateError');
		assert.equal(ex.message, 'boom');
	} finally {
		await cleanup();
	}
});
