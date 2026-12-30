import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-cn-resample-level-entry.mjs`;
const bundle = `${outDir}rtc-cn-resample-level.mjs`;

writeFileSync(
	entry,
	`export { parseNoise, ComfortNoise } from ${JSON.stringify(`${root}src/rtc/cn.ts`)};
export { Resampler } from ${JSON.stringify(`${root}src/rtc/resample.ts`)};
export { AudioLevel } from ${JSON.stringify(`${root}src/rtc/level.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const { parseNoise, ComfortNoise, Resampler, AudioLevel } = await import(
	pathToFileURL(bundle).href
);

test('parseNoise and ComfortNoise handle empty, level-only, and reflection payloads', () => {
	assert.equal(parseNoise(new Uint8Array(0)), null);
	assert.deepEqual(parseNoise(new Uint8Array([0x80 | 60])), {
		level: 60,
		reflections: [],
	});

	const parsed = parseNoise(new Uint8Array([50, 127, 191, 63]));
	assert.ok(parsed);
	assert.equal(parsed.level, 50);
	assert.equal(parsed.reflections.length, 3);
	assert.equal(parsed.reflections[0], 0);
	assert.equal(parsed.reflections[1], 0.5);
	assert.equal(parsed.reflections[2], -0.5);

	// Caps reflection order even on oversized payloads.
	const big = new Uint8Array(64).fill(127);
	big[0] = 40;
	const capped = parseNoise(big);
	assert.ok(capped);
	assert.ok(capped.reflections.length <= 12);

	const cn = new ComfortNoise(48000);
	assert.equal(cn.active, false);
	assert.equal(cn.make(0).length, 0);
	cn.update(parsed);
	assert.equal(cn.active, true);
	const out = cn.make(480);
	assert.equal(out.length, 480);
	for (let i = 0; i < out.length; i++) {
		assert.equal(Number.isFinite(out[i]), true);
	}
	cn.stop();
	assert.equal(cn.active, false);
});

test('Resampler handles empty input and upsampling/downsampling without NaN/Infinity', () => {
	const up = new Resampler(8000, 48000, 1);
	const empty = up.push(new Float32Array(0), 0);
	assert.equal(empty.frames, 0);

	const inFrames = 160;
	const input = new Float32Array(inFrames);
	for (let i = 0; i < inFrames; i++) {
		input[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 8000);
	}
	const upsampled = up.push(input, inFrames);
	assert.ok(upsampled.frames > 0);
	for (let i = 0; i < upsampled.samples.length; i++) {
		assert.equal(Number.isFinite(upsampled.samples[i]), true);
	}

	const down = new Resampler(48000, 16000, 1);
	const downsampled = down.push(upsampled.samples, upsampled.frames);
	assert.ok(downsampled.frames > 0);
	for (let i = 0; i < downsampled.samples.length; i++) {
		assert.equal(Number.isFinite(downsampled.samples[i]), true);
	}
});

test('AudioLevel computes bounded level and energy over 10 ms blocks', () => {
	const al = new AudioLevel();
	assert.equal(al.level, 0);
	assert.equal(al.energy, 0);
	assert.equal(al.duration, 0);

	// 12 blocks of 480 samples at 48 kHz (amplitude 0.5) triggers level update.
	const block = new Float32Array(480).fill(0.5);
	for (let i = 0; i < 12; i++) {
		al.add([block], 480, 48000);
	}
	assert.ok(al.level > 0.49 && al.level < 0.51);
	assert.ok(al.energy > 0 && Number.isFinite(al.energy));
	assert.ok(Math.abs(al.duration - 0.12) < 1e-6);

	// Clamps out-of-range spikes to full scale (1.0).
	const loud = new Float32Array(480).fill(5.0);
	for (let i = 0; i < 12; i++) {
		al.add([loud], 480, 48000);
	}
	assert.equal(al.level, 1);
});
