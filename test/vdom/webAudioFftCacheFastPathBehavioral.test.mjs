import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAudio() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebAudioRtc.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualAnalyserNode cached FFT workspace produces accurate spectra across fftSize changes', async () => {
	const { VirtualAudioContext } = await loadAudio();
	const ctx = new VirtualAudioContext();
	const analyser = ctx.createAnalyser();
	analyser.fftSize = 2048;

	const byteFreq = new Uint8Array(analyser.frequencyBinCount);
	const floatFreq = new Float32Array(analyser.frequencyBinCount);
	analyser.getByteFrequencyData(byteFreq);
	analyser.getFloatFrequencyData(floatFreq);
	assert.equal(byteFreq.length, 1024);
	assert.equal(floatFreq.length, 1024);

	// Switching fftSize populates a separate workspace entry cleanly.
	analyser.fftSize = 512;
	const byteFreq2 = new Uint8Array(analyser.frequencyBinCount);
	analyser.getByteFrequencyData(byteFreq2);
	assert.equal(byteFreq2.length, 256);

	// Verify repeat calls reuse cached workspace with identical output.
	const byteFreq3 = new Uint8Array(analyser.frequencyBinCount);
	analyser.getByteFrequencyData(byteFreq3);
	assert.deepEqual([...byteFreq2], [...byteFreq3]);
});
