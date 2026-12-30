import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadAudioRtc() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w368-beh-'));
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

test('VirtualAnalyserNode fftSize, smoothing, decibel guards, and data outputs', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(1, 256, 8000);
		const an = ctx.createAnalyser();
		assert.equal(an.fftSize, 2048);
		assert.equal(an.frequencyBinCount, 1024);

		an.fftSize = 256;
		assert.equal(an.frequencyBinCount, 128);
		assert.throws(
			() => {
				an.fftSize = 300;
			},
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => {
				an.fftSize = 16;
			},
			(err) => err.name === 'IndexSizeError',
		);

		an.smoothingTimeConstant = 0.5;
		assert.equal(an.smoothingTimeConstant, 0.5);
		assert.throws(
			() => {
				an.smoothingTimeConstant = 1.5;
			},
			(err) => err.name === 'IndexSizeError',
		);

		assert.throws(
			() => {
				an.minDecibels = an.maxDecibels;
			},
			(err) => err.name === 'IndexSizeError',
		);

		const freqBytes = new Uint8Array(an.frequencyBinCount);
		const freqFloats = new Float32Array(an.frequencyBinCount);
		const timeBytes = new Uint8Array(an.fftSize);
		const timeFloats = new Float32Array(an.fftSize);
		an.getByteFrequencyData(freqBytes);
		an.getFloatFrequencyData(freqFloats);
		an.getByteTimeDomainData(timeBytes);
		an.getFloatTimeDomainData(timeFloats);
		assert.equal(timeBytes[0], 128);
	} finally {
		await cleanup();
	}
});

test('VirtualBiquadFilterNode defaults, type switching, and frequency response', async () => {
	const { war, cleanup } = await loadAudioRtc();
	try {
		const ctx = new war.VirtualOfflineAudioContext(1, 256, 8000);
		const f = ctx.createBiquadFilter();
		assert.equal(f.type, 'lowpass');
		f.type = 'highpass';
		f.frequency.value = 1000;
		f.Q.value = 2;
		f.gain.value = 3;

		const hz = new Float32Array([100, 1000, 3000]);
		const mag = new Float32Array(3);
		const phase = new Float32Array(3);
		f.getFrequencyResponse(hz, mag, phase);
		assert.equal(
			mag.every((v) => Number.isFinite(v) && v >= 0),
			true,
		);
		assert.equal(
			phase.every((v) => Number.isFinite(v)),
			true,
		);
	} finally {
		await cleanup();
	}
});
