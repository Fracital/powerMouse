import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w586-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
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

test('VirtualPerformance sorts, filters, and clears marks and measures selectively', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let tick = 100;
		const perf = new mod.VirtualPerformance({
			timeOrigin: 1700000000000,
			now: () => tick,
		});
		assert.equal(perf.timeOrigin, 1700000000000);
		assert.equal(perf.now(), 100);

		for (const bad of [-1, NaN, Infinity]) {
			assert.throws(() => perf.mark('bad', { startTime: bad }), TypeError);
		}

		perf.mark('b', { startTime: 50 });
		perf.mark('a', { startTime: 10, detail: { step: 1 } });
		perf.mark('dup', { startTime: 25 });

		const m1 = perf.measure('span', 'a', 'b');
		assert.equal(m1.startTime, 10);
		assert.equal(m1.duration, 40);

		const m2 = perf.measure('dup', 'dup');
		assert.equal(m2.startTime, 25);
		assert.equal(m2.duration, 75);

		tick = 120;
		const m3 = perf.measure('fromZero');
		assert.equal(m3.startTime, 0);
		assert.equal(m3.duration, 120);

		// getEntries returns sorted by startTime
		const starts = perf.getEntries().map((e) => e.startTime);
		assert.deepEqual(starts, [0, 10, 10, 25, 25, 50]);

		assert.equal(perf.getEntriesByType('mark').length, 3);
		assert.equal(perf.getEntriesByType('measure').length, 3);
		assert.equal(perf.getEntriesByName('dup').length, 2);
		assert.equal(perf.getEntriesByName('dup', 'mark').length, 1);
		assert.equal(perf.getEntriesByName('dup', 'measure').length, 1);

		// selective clearMarks / clearMeasures
		perf.clearMarks('dup');
		assert.equal(perf.getEntriesByName('dup', 'mark').length, 0);
		assert.equal(perf.getEntriesByName('dup', 'measure').length, 1);

		perf.clearMarks();
		assert.equal(perf.getEntriesByType('mark').length, 0);
		assert.equal(perf.getEntriesByType('measure').length, 3);

		perf.clearMeasures('span');
		assert.equal(perf.getEntriesByType('measure').length, 2);

		perf.clearMeasures();
		assert.equal(perf.getEntries().length, 0);
	} finally {
		await cleanup();
	}
});
