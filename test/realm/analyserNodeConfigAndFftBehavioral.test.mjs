import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w412-beh-'));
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

test('VirtualAnalyserNode validates fftSize, decibel bounds, and smoothingTimeConstant', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);
		assert.throws(
			() =>
				new mod.VirtualAnalyserNode(ctx, {
					minDecibels: -20,
					maxDecibels: -30,
				}),
			(err) => err.name === 'IndexSizeError',
		);

		const analyser = new mod.VirtualAnalyserNode(ctx, {
			fftSize: 64,
			minDecibels: -90,
			maxDecibels: -10,
			smoothingTimeConstant: 0.5,
		});
		assert.equal(analyser.fftSize, 64);
		assert.equal(analyser.frequencyBinCount, 32);
		assert.equal(analyser.minDecibels, -90);
		assert.equal(analyser.maxDecibels, -10);
		assert.equal(analyser.smoothingTimeConstant, 0.5);

		assert.throws(
			() => {
				analyser.fftSize = 48;
			},
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => {
				analyser.minDecibels = -5;
			},
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => {
				analyser.maxDecibels = -95;
			},
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => {
				analyser.smoothingTimeConstant = 1.5;
			},
			(err) => err.name === 'IndexSizeError',
		);
	} finally {
		await cleanup();
	}
});

test('VirtualAnalyserNode captures rendered samples and outputs time/frequency data', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const ctx = new mod.VirtualOfflineAudioContext(1, 64, 48000);
		const buf = ctx.createBuffer(1, 64, 48000);
		const data = buf.getChannelData(0);
		for (let i = 0; i < 64; i++) {
			data[i] = Math.sin((2 * Math.PI * 4 * i) / 64) * 0.5;
		}
		const src = ctx.createBufferSource();
		src.buffer = buf;
		const analyser = ctx.createAnalyser();
		analyser.fftSize = 64;
		src.connect(analyser);
		analyser.connect(ctx.destination);
		src.start(0);

		await ctx.startRendering();

		const floatTime = new Float32Array(64);
		analyser.getFloatTimeDomainData(floatTime);
		assert.ok(Math.abs(floatTime[4] - 0.5) < 1e-4);

		const byteFreq = new Uint8Array(analyser.frequencyBinCount);
		analyser.getByteFrequencyData(byteFreq);
		assert.ok(byteFreq[4] > 0, `expected energy in bin 4, got ${byteFreq[4]}`);
	} finally {
		await cleanup();
	}
});
