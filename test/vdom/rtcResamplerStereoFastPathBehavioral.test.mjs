import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/resample.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('Resampler stereo specialized loop matches independent mono channels bit-exactly', async () => {
	const { Resampler } = await loadModule();
	const frames = 441;
	const left = new Float32Array(frames);
	const right = new Float32Array(frames);
	const stereo = new Float32Array(frames * 2);
	for (let i = 0; i < frames; i++) {
		left[i] = Math.sin(i * 0.11);
		right[i] = Math.cos(i * 0.07) * 0.5;
		stereo[i] = left[i];
		stereo[frames + i] = right[i];
	}

	// Both interpolated (44.1k -> 48k) and mix===0 (48k -> 24k) paths.
	for (const [from, to] of [
		[44100, 48000],
		[48000, 24000],
	]) {
		const mL = new Resampler(from, to, 1);
		const mR = new Resampler(from, to, 1);
		const st = new Resampler(from, to, 2);
		for (let block = 0; block < 4; block++) {
			const rL = mL.push(left, frames);
			const rR = mR.push(right, frames);
			const rS = st.push(stereo, frames);
			assert.equal(rS.frames, rL.frames);
			assert.equal(rS.frames, rR.frames);
			assert.deepEqual(rS.samples.subarray(0, rS.frames), rL.samples);
			assert.deepEqual(rS.samples.subarray(rS.frames), rR.samples);
		}
	}
});
