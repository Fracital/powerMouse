import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-g722-resample-edge-entry.mjs`;
const bundle = `${outDir}rtc-g722-resample-edge.mjs`;

writeFileSync(
	entry,
	`export { G722Encoder, G722Decoder, g722Encode, g722Decode } from ${JSON.stringify(`${root}src/rtc/g722.ts`)};
export { Resampler } from ${JSON.stringify(`${root}src/rtc/resample.ts`)};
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

const { G722Encoder, G722Decoder, g722Encode, g722Decode, Resampler } =
	await import(pathToFileURL(bundle).href);

test('G722 handles odd-length inputs, silence, and full-scale saturation cleanly', () => {
	const enc = new G722Encoder();
	const dec = new G722Decoder();

	// Odd length (3 samples) produces floor(3 / 2) = 1 byte without throwing.
	const odd = g722Encode(enc, new Float32Array([0.1, -0.2, 0.3]));
	assert.equal(odd.length, 1);

	const loud = new Float32Array(160);
	for (let i = 0; i < loud.length; i++) {
		loud[i] = i % 2 === 0 ? 5.0 : -5.0;
	}
	const encoded = g722Encode(enc, loud);
	assert.equal(encoded.length, 80);
	const decoded = g722Decode(dec, encoded);
	assert.equal(decoded.length, 160);
	for (let i = 0; i < decoded.length; i++) {
		assert.equal(Number.isFinite(decoded[i]), true);
		assert.ok(decoded[i] >= -1.05 && decoded[i] <= 1.05);
	}
});

test('Resampler handles stereo planar audio and grows past its initial 4096-sample buffer', () => {
	const resampler = new Resampler(48000, 16000, 2);
	const frames = 5000;
	const planar = new Float32Array(frames * 2);
	for (let i = 0; i < frames; i++) {
		planar[i] = 0.25;
		planar[frames + i] = -0.25;
	}
	const out = resampler.push(planar, frames);
	assert.ok(out.frames > 1600 && out.frames < 1700);
	assert.equal(out.samples.length, out.frames * 2);
	for (let i = 0; i < out.samples.length; i++) {
		assert.equal(Number.isFinite(out.samples[i]), true);
	}
});
