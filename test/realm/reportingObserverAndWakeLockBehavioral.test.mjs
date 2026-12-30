import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadW3() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w372-beh-'));
	const out = path.join(dir, 'w3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const w3 = await import(pathToFileURL(out).href);
	return {
		w3,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualReportingObserver observe, buffered reports, takeRecords, and disconnect', async () => {
	const { w3, cleanup } = await loadW3();
	try {
		const hub = new w3.VirtualReportingHub();
		hub.report('deprecation', 'https://rep.example/', {
			id: 'old-api',
			message: 'deprecated',
		});

		const seen = [];
		const obs = new w3.VirtualReportingObserver(
			(reports) => {
				for (const r of reports) seen.push([r.type, r.body.id]);
			},
			{ types: ['deprecation'], buffered: true },
			hub,
		);
		obs.observe();
		await new Promise((r) => queueMicrotask(() => queueMicrotask(r)));
		assert.deepEqual(seen, [['deprecation', 'old-api']]);

		hub.report('intervention', 'https://rep.example/', { id: 'int-1' });
		hub.report('deprecation', 'https://rep.example/', { id: 'dep-2' });
		const taken = obs.takeRecords();
		assert.equal(taken.length, 1);
		assert.equal(taken[0].body.id, 'dep-2');

		obs.disconnect();
		hub.report('deprecation', 'https://rep.example/', {
			id: 'after-disconnect',
		});
		assert.equal(obs.takeRecords().length, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualWakeLock request, release event, and invalid type guard', async () => {
	const { w3, cleanup } = await loadW3();
	try {
		const wl = new w3.VirtualWakeLock();
		await assert.rejects(() => wl.request('invalid'), TypeError);

		const sentinel = await wl.request('screen');
		assert.equal(sentinel.type, 'screen');
		assert.equal(sentinel.released, false);

		let fired = 0;
		sentinel.addEventListener('release', () => {
			fired++;
		});
		await sentinel.release();
		await sentinel.release(); // idempotent
		assert.equal(sentinel.released, true);
		assert.equal(fired, 1);
	} finally {
		await cleanup();
	}
});
