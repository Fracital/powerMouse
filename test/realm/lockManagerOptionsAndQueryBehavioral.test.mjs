import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w565-beh-'));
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

test('VirtualLockManager validates option combos and supports ifAvailable, steal, and query snapshots', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const mgr = new mod.VirtualLockManager('https://app.example', {
			clientId: 'c1',
		});

		await assert.rejects(
			() => mgr.request('r', { mode: 'bogus' }, () => {}),
			TypeError,
		);
		await assert.rejects(
			() => mgr.request('r', { steal: true, ifAvailable: true }, () => {}),
			(e) => e.name === 'NotSupportedError',
		);
		await assert.rejects(
			() => mgr.request('r', { steal: true, mode: 'shared' }, () => {}),
			(e) => e.name === 'NotSupportedError',
		);
		const ac = new AbortController();
		await assert.rejects(
			() => mgr.request('r', { steal: true, signal: ac.signal }, () => {}),
			(e) => e.name === 'NotSupportedError',
		);
		await assert.rejects(
			() =>
				mgr.request('r', { ifAvailable: true, signal: ac.signal }, () => {}),
			(e) => e.name === 'NotSupportedError',
		);

		const preAborted = new AbortController();
		preAborted.abort(new Error('already-aborted'));
		await assert.rejects(
			() => mgr.request('r', { signal: preAborted.signal }, () => {}),
			/already-aborted/,
		);

		// Hold lock and verify ifAvailable gets null + query snapshot reflects held/pending.
		let release;
		const holder = mgr.request('job', async () => {
			await new Promise((r) => {
				release = r;
			});
		});

		const unavailable = await mgr.request('job', { ifAvailable: true }, (l) =>
			l === null ? 'busy' : 'acquired',
		);
		assert.equal(unavailable, 'busy');

		const snap = await mgr.query();
		assert.deepEqual(snap.held, [
			{ name: 'job', mode: 'exclusive', clientId: 'c1' },
		]);
		assert.deepEqual(snap.pending, []);

		// Steal replaces the held lock immediately.
		const stolen = await mgr.request('job', { steal: true }, (l) => l.name);
		assert.equal(stolen, 'job');

		release();
		await holder;

		assert.deepEqual((await mgr.query()).held, []);
	} finally {
		await cleanup();
	}
});
