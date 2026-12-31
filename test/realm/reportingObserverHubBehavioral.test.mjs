import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w420-beh-'));
	const out = path.join(dir, 'wave3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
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

test('VirtualReportingObserver replays bounded buffer, filters types, and drains via takeRecords', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		assert.throws(() => new mod.VirtualReportingObserver(null), TypeError);

		const hub = new mod.VirtualReportingHub(2);
		hub.report('deprecation', 'https://a.test/1', { id: 'r1' });
		hub.report('csp-violation', 'https://a.test/2', { id: 'r2' });
		hub.report('deprecation', 'https://a.test/3', { id: 'r3' });

		const batches = [];
		const ObsClass = mod.createReportingObserverClass(hub);
		const obs = new ObsClass(
			(reports, self) => {
				assert.equal(self, obs);
				batches.push(reports.map((r) => r.url));
			},
			{ types: ['deprecation'], buffered: true },
		);

		obs.observe();
		// Buffer held only the last 2 reports (r2 csp, r3 deprecation).
		const drained = obs.takeRecords();
		assert.deepEqual(
			drained.map((r) => r.url),
			['https://a.test/3'],
		);

		hub.report('csp-violation', 'https://a.test/4', { id: 'r4' });
		hub.report('deprecation', 'https://a.test/5', { id: 'r5' });
		await Promise.resolve();
		assert.deepEqual(batches, [['https://a.test/5']]);

		obs.disconnect();
		hub.report('deprecation', 'https://a.test/6', { id: 'r6' });
		await Promise.resolve();
		assert.equal(batches.length, 1);

		hub.clearBuffer();
		const obs2 = new ObsClass(
			(reports) => {
				batches.push(reports.map((r) => r.url));
			},
			{ buffered: true },
		);
		obs2.observe();
		assert.deepEqual(obs2.takeRecords(), []);
		obs2.disconnect();
	} finally {
		await cleanup();
	}
});
