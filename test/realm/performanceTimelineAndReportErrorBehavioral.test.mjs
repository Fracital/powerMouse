import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w403-beh-'));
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

test('VirtualPerformance handles marks, measures, sorting, cloning, and clearing', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let tick = 10;
		const perf = new mod.VirtualPerformance({
			timeOrigin: 1000,
			now: () => tick,
		});
		assert.deepEqual(perf.toJSON(), { timeOrigin: 1000 });

		const detail = { step: 1 };
		const m1 = perf.mark('start', { detail });
		detail.step = 999;
		assert.equal(m1.detail.step, 1);
		assert.equal(m1.toJSON().entryType, 'mark');

		tick = 45;
		perf.mark('end');
		const mEarly = perf.mark('early', { startTime: 2 });
		assert.equal(mEarly.startTime, 2);

		const meas1 = perf.measure('span', 'start', 'end');
		assert.equal(meas1.startTime, 10);
		assert.equal(meas1.duration, 35);

		const meas2 = perf.measure('dur-only', {
			start: 5,
			duration: 20,
			detail: { ok: true },
		});
		assert.equal(meas2.startTime, 5);
		assert.equal(meas2.duration, 20);
		assert.deepEqual(meas2.toJSON().detail, { ok: true });

		const meas3 = perf.measure('end-dur', { end: 50, duration: 15 });
		assert.equal(meas3.startTime, 35);
		assert.equal(meas3.duration, 15);

		assert.deepEqual(
			perf.getEntries().map((e) => e.name),
			['early', 'dur-only', 'start', 'span', 'end-dur', 'end'],
		);
		assert.equal(perf.getEntriesByType('mark').length, 3);
		assert.equal(perf.getEntriesByType('measure').length, 3);
		assert.equal(perf.getEntriesByName('span', 'measure').length, 1);
		assert.equal(perf.getEntriesByName('span', 'mark').length, 0);

		perf.clearMarks('early');
		assert.equal(perf.getEntriesByType('mark').length, 2);
		perf.clearMarks();
		assert.equal(perf.getEntriesByType('mark').length, 0);

		perf.clearMeasures('span');
		assert.equal(perf.getEntriesByType('measure').length, 2);
		perf.clearMeasures();
		assert.equal(perf.getEntriesByType('measure').length, 0);
	} finally {
		await cleanup();
	}
});

test('VirtualPerformance validates bad inputs and reportError forwards to sink', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const perf = new mod.VirtualPerformance({ now: () => 5 });
		assert.throws(() => perf.mark('bad', { startTime: -1 }), TypeError);
		assert.throws(() => perf.mark('bad', { startTime: Number.NaN }), TypeError);
		assert.throws(() => perf.measure('x', { start: 1 }, 'end'), TypeError);
		assert.throws(() => perf.measure('x', {}), TypeError);
		assert.throws(
			() => perf.measure('x', { start: 1, duration: 2, end: 3 }),
			TypeError,
		);
		assert.throws(
			() => perf.measure('x', { start: 1, duration: Number.POSITIVE_INFINITY }),
			TypeError,
		);
		assert.throws(
			() => perf.measure('x', 'no-such-mark'),
			(err) => err.name === 'SyntaxError',
		);
		assert.throws(() => perf.measure('x', { start: -5 }), TypeError);

		// Missing sink is a safe no-op.
		mod.virtualReportError(new Error('ignored'));
		const seen = [];
		const report = mod.createVirtualReportError((err) => seen.push(err));
		const boom = new Error('boom');
		report(boom);
		assert.deepEqual(seen, [boom]);
	} finally {
		await cleanup();
	}
});
