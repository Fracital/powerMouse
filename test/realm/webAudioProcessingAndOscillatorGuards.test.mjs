import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualAudioProcessingEvent rejects non-finite playbackTime instead of coercing NaN to 0', async () => {
	const { VirtualAudioBuffer, VirtualAudioProcessingEvent } =
		await loadModule();
	const buf = new VirtualAudioBuffer({ length: 128, sampleRate: 48000 });

	for (const bad of [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		undefined,
	]) {
		assert.throws(
			() =>
				new VirtualAudioProcessingEvent('audioprocess', {
					playbackTime: bad,
					inputBuffer: buf,
					outputBuffer: buf,
				}),
			TypeError,
		);
	}

	const ev = new VirtualAudioProcessingEvent('audioprocess', {
		playbackTime: 1.5,
		inputBuffer: buf,
		outputBuffer: buf,
	});
	assert.equal(ev.playbackTime, 1.5);
});

test('VirtualOscillatorNode reads periodicWave and type option getters only once', async () => {
	const { VirtualOfflineAudioContext, VirtualOscillatorNode } =
		await loadModule();
	const ctx = new VirtualOfflineAudioContext(1, 128, 48000);
	const wave = ctx.createPeriodicWave(
		new Float32Array([0, 1]),
		new Float32Array([0, 0]),
	);

	let typeReads = 0;
	let waveReads = 0;
	const osc1 = new VirtualOscillatorNode(ctx, {
		get periodicWave() {
			waveReads++;
			return undefined;
		},
		get type() {
			typeReads++;
			return 'square';
		},
	});
	assert.equal(waveReads, 1);
	assert.equal(typeReads, 1);
	assert.equal(osc1.type, 'square');

	let waveReads2 = 0;
	const osc2 = new VirtualOscillatorNode(ctx, {
		get periodicWave() {
			waveReads2++;
			return wave;
		},
	});
	assert.equal(waveReads2, 1);
	assert.equal(osc2.type, 'custom');
});
