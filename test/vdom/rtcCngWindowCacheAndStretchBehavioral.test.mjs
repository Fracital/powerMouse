import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRtc() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { ComfortNoiseEncoder } from './src/rtc/cng.ts';
				export { STRETCH_INPUT, stretch } from './src/rtc/stretch.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeNoise(len, amp) {
	const out = new Int16Array(len);
	let x = 0x12345678;
	for (let i = 0; i < len; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		out[i] = Math.round((((x >>> 0) / 0xffffffff) * 2 - 1) * amp);
	}
	return out;
}

test('ComfortNoiseEncoder handles 8kHz and 16kHz SID and non-SID frames with cached Hanning window', async () => {
	const { ComfortNoiseEncoder } = await loadRtc();

	const enc8 = new ComfortNoiseEncoder({ sampleRate: 8000, sidInterval: 100 });
	const block8 = makeNoise(160, 800);
	const first8 = enc8.encode(block8, true);
	assert.ok(first8 instanceof Uint8Array && first8.length >= 1);
	const quiet8 = enc8.encode(block8, false);
	assert.ok(quiet8 === null || quiet8 instanceof Uint8Array);

	// 16kHz path with block-size change triggers Hanning window recompute cleanly.
	const enc16 = new ComfortNoiseEncoder({
		sampleRate: 16000,
		sidInterval: 100,
	});
	const block16 = makeNoise(320, 900);
	const first16 = enc16.encode(block16, true);
	assert.ok(first16 instanceof Uint8Array && first16.length >= 1);
	const next16 = enc16.encode(block16, false);
	assert.ok(next16 === null || next16 instanceof Uint8Array);
	const resized16 = enc16.encode(makeNoise(160, 900), true);
	assert.ok(resized16 instanceof Uint8Array && resized16.length >= 1);
});

test('stretch accelerates and expands periodic 48kHz audio cleanly', async () => {
	const { STRETCH_INPUT, stretch } = await loadRtc();
	const input = new Float32Array(STRETCH_INPUT);
	for (let i = 0; i < input.length; i++) {
		input[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
	}
	const shorter = stretch([input], input.length, 'accelerate', 0, 0);
	assert.ok(shorter !== null);
	assert.ok(shorter.length < input.length);
	assert.ok(shorter.change < 0);
	const longer = stretch([input], input.length, 'preemptive', 0, 0);
	assert.ok(longer !== null);
	assert.ok(longer.length > input.length);
	assert.ok(longer.change > 0);
});
