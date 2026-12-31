import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w467-beh-'));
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

test('VirtualBiquadFilterNode handles null/non-finite options, type guards, and length mismatch', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);

		const def = new mod.VirtualBiquadFilterNode(ctx, null);
		assert.equal(def.type, 'lowpass');
		assert.equal(def.frequency.value, 350);
		assert.equal(def.detune.value, 0);
		assert.equal(def.Q.value, 1);
		assert.equal(def.gain.value, 0);

		const nanOpts = new mod.VirtualBiquadFilterNode(ctx, {
			frequency: NaN,
			detune: Infinity,
			Q: -Infinity,
			gain: NaN,
		});
		assert.equal(nanOpts.frequency.value, 350);
		assert.equal(nanOpts.detune.value, 0);
		assert.equal(nanOpts.Q.value, 1);
		assert.equal(nanOpts.gain.value, 0);

		assert.throws(() => {
			def.type = 'invalid-filter';
		}, TypeError);

		def.type = 'allpass';
		assert.equal(def.type, 'allpass');

		const freqs = new Float32Array([100, 1000, 5000]);
		const mags = new Float32Array(3);
		const phases = new Float32Array(3);

		assert.throws(
			() => def.getFrequencyResponse(freqs, new Float32Array(2), phases),
			(err) => err && err.name === 'InvalidAccessError',
		);
		assert.throws(
			() => def.getFrequencyResponse(freqs, mags, new Float32Array(4)),
			(err) => err && err.name === 'InvalidAccessError',
		);

		def.getFrequencyResponse(freqs, mags, phases);
		for (let i = 0; i < mags.length; i++) {
			assert.ok(Math.abs(mags[i] - 1) < 1e-4, `expected ~1, got ${mags[i]}`);
		}
	} finally {
		await cleanup();
	}
});
