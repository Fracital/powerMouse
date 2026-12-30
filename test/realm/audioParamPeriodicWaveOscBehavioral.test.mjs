import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w343-beh-'));
	const out = path.join(dir, 'war.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const war = await import(pathToFileURL(out).href);
	return {
		war,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualAudioParam clamping, automationRate, scheduling, and validation guards', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const mutations = [];
		const param = new war.VirtualAudioParam(0.5, 0, 1, 'a-rate', (info) =>
			mutations.push(info),
		);
		assert.equal(param.value, 0.5);
		assert.equal(param.automationRate, 'a-rate');

		param.automationRate = 'k-rate';
		assert.equal(param.automationRate, 'k-rate');
		assert.throws(() => {
			param.automationRate = 'bad-rate';
		}, TypeError);

		// clamping and non-finite setter ignore
		param.value = 5;
		assert.equal(param.value, 1);
		param.value = -2;
		assert.equal(param.value, 0);
		param.value = Number.NaN;
		assert.equal(param.value, 0);

		param
			.setValueAtTime(0.2, 0)
			.linearRampToValueAtTime(0.8, 1)
			.exponentialRampToValueAtTime(0.4, 2);
		assert.equal(mutations.length >= 5, true);

		assert.throws(
			() => param.setValueAtTime(Number.POSITIVE_INFINITY, 0),
			TypeError,
		);
		assert.throws(
			() => param.linearRampToValueAtTime(Number.NaN, 1),
			TypeError,
		);
		assert.throws(() => param.exponentialRampToValueAtTime(0, 1), RangeError);
		assert.throws(
			() => param.exponentialRampToValueAtTime(0.5, -1),
			RangeError,
		);

		param.cancelScheduledValues(1);
		assert.equal(typeof param.cancelScheduledValues, 'function');
	} finally {
		await cleanup();
	}
});

test('VirtualPeriodicWave validation and VirtualOscillatorNode offline render', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(1, 256, 8000);
		const wave = ctx.createPeriodicWave(
			new Float32Array([0, 0, 0]),
			new Float32Array([0, 1, 0.25]),
			{ disableNormalization: true },
		);
		assert.equal(wave._real.length, 3);
		assert.equal(wave._disableNormalization, true);

		assert.throws(
			() =>
				ctx.createPeriodicWave(
					new Float32Array([0, 1]),
					new Float32Array([0, 1, 2]),
				),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() =>
				ctx.createPeriodicWave(new Float32Array([0]), new Float32Array([1])),
			(err) => err.name === 'IndexSizeError',
		);

		const osc = ctx.createOscillator();
		osc.frequency.value = 440;
		osc.setPeriodicWave(wave);
		assert.equal(osc.type, 'custom');
		osc.connect(ctx.destination);
		osc.start(0);
		osc.stop(256 / 8000);

		const rendered = await ctx.startRendering();
		assert.equal(rendered.numberOfChannels, 1);
		assert.equal(rendered.length, 256);
		const ch = rendered.getChannelData(0);
		let maxAbs = 0;
		for (let i = 0; i < ch.length; i++) {
			const a = Math.abs(ch[i]);
			if (a > maxAbs) maxAbs = a;
		}
		assert.equal(maxAbs > 0, true);
	} finally {
		await cleanup();
	}
});
