import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w524-beh-'));
	const out = path.join(dir, 'web.mjs');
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

test('VirtualPerformance validates mark/measure options and computes durations accurately', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let tick = 100;
		const perf = new mod.VirtualPerformance({
			timeOrigin: 1000,
			now: () => tick,
		});
		assert.equal(perf.timeOrigin, 1000);
		assert.equal(perf.now(), 100);

		assert.throws(() => perf.mark('neg', { startTime: -1 }), TypeError);
		assert.throws(() => perf.mark('nan', { startTime: Number.NaN }), TypeError);
		assert.throws(
			() => perf.mark('inf', { startTime: Number.POSITIVE_INFINITY }),
			TypeError,
		);

		assert.throws(
			() => perf.measure('both', { start: 10 }, 'endMark'),
			TypeError,
		);
		assert.throws(() => perf.measure('empty', {}), TypeError);
		assert.throws(
			() => perf.measure('all3', { start: 1, duration: 2, end: 3 }),
			TypeError,
		);
		assert.throws(
			() => perf.measure('badDur', { start: 1, duration: Number.NaN }),
			TypeError,
		);
		assert.throws(() => perf.measure('missing', 'no-such-mark'));

		perf.mark('b', { startTime: 50 });
		perf.mark('a', { startTime: 10, detail: { phase: 'init' } });

		const m1 = perf.measure('span', 'a', 'b');
		assert.equal(m1.startTime, 10);
		assert.equal(m1.duration, 40);

		const m2 = perf.measure('withDur', {
			start: 'a',
			duration: 15,
			detail: { ok: true },
		});
		assert.equal(m2.startTime, 10);
		assert.equal(m2.duration, 15);
		assert.deepEqual(m2.detail, { ok: true });

		const m3 = perf.measure('endDur', { end: 80, duration: 25 });
		assert.equal(m3.startTime, 55);
		assert.equal(m3.duration, 25);

		const m4 = perf.measure('endOnly', { end: 'b' });
		assert.equal(m4.startTime, 0);
		assert.equal(m4.duration, 50);

		tick = 120;
		const m5 = perf.measure('fromZero');
		assert.equal(m5.startTime, 0);
		assert.equal(m5.duration, 120);

		// getEntries returns sorted by startTime.
		const starts = perf.getEntries().map((e) => e.startTime);
		assert.deepEqual(
			starts,
			[...starts].sort((x, y) => x - y),
		);

		assert.equal(perf.getEntriesByType('mark').length, 2);
		assert.equal(perf.getEntriesByType('measure').length, 5);
		assert.equal(perf.getEntriesByName('a', 'mark').length, 1);
		assert.equal(perf.getEntriesByName('a', 'measure').length, 0);

		perf.clearMarks('a');
		assert.equal(perf.getEntriesByType('mark').length, 1);
		perf.clearMarks();
		assert.equal(perf.getEntriesByType('mark').length, 0);

		perf.clearMeasures('span');
		assert.equal(perf.getEntriesByType('measure').length, 4);
		perf.clearMeasures();
		assert.equal(perf.getEntriesByType('measure').length, 0);
	} finally {
		await cleanup();
	}
});
