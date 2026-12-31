import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w405-beh-'));
	const out = path.join(dir, 'audio.mjs');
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

test('VirtualBiquadFilterNode getFrequencyResponse matches filter shapes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 128, 48000);
		const freqs = new Float32Array([50, 1000, 15000]);
		const mag = new Float32Array(3);
		const phase = new Float32Array(3);

		const lp = ctx.createBiquadFilter();
		lp.type = 'lowpass';
		lp.frequency.value = 1000;
		lp.Q.value = 0.707;
		lp.getFrequencyResponse(freqs, mag, phase);
		assert.ok(mag[0] > 0.9, `lowpass passband too low: ${mag[0]}`);
		assert.ok(mag[2] < 0.05, `lowpass stopband too high: ${mag[2]}`);

		const hp = ctx.createBiquadFilter();
		hp.type = 'highpass';
		hp.frequency.value = 1000;
		hp.getFrequencyResponse(freqs, mag, phase);
		assert.ok(mag[0] < 0.05, `highpass stopband too high: ${mag[0]}`);
		assert.ok(mag[2] > 0.9, `highpass passband too low: ${mag[2]}`);

		const ap = ctx.createBiquadFilter();
		ap.type = 'allpass';
		ap.frequency.value = 1000;
		ap.getFrequencyResponse(freqs, mag, phase);
		for (let i = 0; i < 3; i++) {
			assert.ok(Math.abs(mag[i] - 1) < 1e-4, `allpass mag[${i}]=${mag[i]}`);
		}

		const notch = ctx.createBiquadFilter();
		notch.type = 'notch';
		notch.frequency.value = 1000;
		notch.Q.value = 5;
		notch.getFrequencyResponse(freqs, mag, phase);
		assert.ok(mag[1] < 0.05, `notch dip too high: ${mag[1]}`);
		assert.ok(mag[0] > 0.95 && mag[2] > 0.95);
	} finally {
		await cleanup();
	}
});

test('VirtualBiquadFilterNode defaults non-finite options and enforces guards', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 128, 48000);
		const filter = new mod.VirtualBiquadFilterNode(ctx, {
			frequency: Number.NaN,
			detune: Number.POSITIVE_INFINITY,
			Q: Number.NaN,
			gain: Number.NaN,
		});
		assert.equal(filter.frequency.value, 350);
		assert.equal(filter.detune.value, 0);
		assert.equal(filter.Q.value, 1);
		assert.equal(filter.gain.value, 0);

		assert.throws(() => {
			filter.type = 'invalid-filter';
		}, TypeError);

		assert.throws(
			() =>
				filter.getFrequencyResponse(
					new Float32Array(2),
					new Float32Array(3),
					new Float32Array(2),
				),
			(err) => err.name === 'InvalidAccessError',
		);
	} finally {
		await cleanup();
	}
});
