import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w468-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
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

test('VirtualPeriodicWave defaults, defensive copies, and length/size guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);

		const def = new mod.VirtualPeriodicWave(ctx, null);
		assert.deepEqual(Array.from(def._real), [0, 0]);
		assert.deepEqual(Array.from(def._imag), [0, 1]);
		assert.equal(def._disableNormalization, false);

		const real = [0, 0.5, 0.25];
		const imag = [0, 1, 0];
		const custom = new mod.VirtualPeriodicWave(ctx, {
			real,
			imag,
			disableNormalization: true,
		});
		real[1] = 99;
		assert.equal(custom._real[1], 0.5);
		assert.equal(custom._disableNormalization, true);

		assert.throws(
			() => new mod.VirtualPeriodicWave(ctx, { real: [0], imag: [0] }),
			(err) => err && err.name === 'IndexSizeError',
		);
		assert.throws(
			() => new mod.VirtualPeriodicWave(ctx, { real: [0, 1], imag: [0, 1, 2] }),
			(err) => err && err.name === 'IndexSizeError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualAudioParam setValueCurveAtTime, cancelScheduledValues, and cancelAndHoldAtTime', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const mutations = [];
		const param = new mod.VirtualAudioParam(0, -10, 10, 'a-rate', (info) =>
			mutations.push(info),
		);

		assert.throws(() => param.setValueCurveAtTime([0, 1], -1, 1), RangeError);
		assert.throws(() => param.setValueCurveAtTime([0, 1], 0, 0), RangeError);
		assert.throws(
			() => param.setValueCurveAtTime([0], 0, 1),
			(err) => err && err.name === 'InvalidStateError',
		);
		assert.throws(() => param.setValueCurveAtTime([0, NaN], 0, 1), TypeError);

		param.setValueCurveAtTime([0, 1], 0, 1);
		param.setValueAtTime(5, 2);
		assert.ok(Math.abs(param._getValueAtTime(0.5) - 0.5) < 1e-6);

		param.cancelScheduledValues(1.5);
		assert.equal(param._getValueAtTime(3), 1);
		assert.equal(
			mutations[mutations.length - 1].method,
			'cancelScheduledValues',
		);

		param.cancelAndHoldAtTime(0.5);
		assert.ok(Math.abs(param._getValueAtTime(0.5) - 0.5) < 1e-6);
		assert.ok(Math.abs(param._getValueAtTime(2.0) - 0.5) < 1e-6);
	} finally {
		await cleanup();
	}
});
