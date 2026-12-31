import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w413-beh-'));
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

test('VirtualPeriodicWave validates array lengths and sets Oscillator custom mode', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);
		assert.throws(
			() => new mod.VirtualPeriodicWave(ctx, { real: [0, 1], imag: [0] }),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => new mod.VirtualPeriodicWave(ctx, { real: [0], imag: [1] }),
			(err) => err.name === 'IndexSizeError',
		);

		const osc = ctx.createOscillator();
		assert.throws(
			() => {
				osc.type = 'custom';
			},
			(err) => err.name === 'InvalidStateError',
		);

		const wave = new mod.VirtualPeriodicWave(ctx, {
			real: [0, 0.5, 0],
			imag: [0, 0, 0.5],
			disableNormalization: true,
		});
		osc.setPeriodicWave(wave);
		assert.equal(osc.type, 'custom');
		osc.frequency.value = 750;
		osc.connect(ctx.destination);
		osc.start(0);

		const rendered = await ctx.startRendering();
		const samples = rendered.getChannelData(0);
		let energy = 0;
		for (let i = 0; i < samples.length; i++) {
			energy += samples[i] * samples[i];
		}
		assert.ok(
			energy > 0.1,
			`expected non-silent custom wave, energy=${energy}`,
		);
	} finally {
		await cleanup();
	}
});

test('VirtualOscillatorNode renders sine, square, sawtooth, and triangle waveforms', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		for (const type of ['sine', 'square', 'sawtooth', 'triangle']) {
			const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);
			const osc = ctx.createOscillator();
			osc.type = type;
			osc.frequency.value = 750;
			osc.connect(ctx.destination);
			osc.start(0);
			const out = await ctx.startRendering();
			const ch = out.getChannelData(0);
			let maxAbs = 0;
			for (let i = 0; i < ch.length; i++) {
				const v = Math.abs(ch[i]);
				if (v > maxAbs) maxAbs = v;
			}
			assert.ok(maxAbs > 0.5, `${type} peak too low: ${maxAbs}`);
			if (type === 'square') {
				assert.ok(Math.abs(Math.abs(ch[1]) - 1) < 1e-4);
			}
		}
	} finally {
		await cleanup();
	}
});
