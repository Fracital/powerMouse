import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-level-stretch-edge-entry.mjs`;
const bundle = `${outDir}rtc-level-stretch-edge.mjs`;

writeFileSync(
	entry,
	`export { AudioLevel } from ${JSON.stringify(`${root}src/rtc/level.ts`)};
export { STRETCH_INPUT, stretch } from ${JSON.stringify(`${root}src/rtc/stretch.ts`)};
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

const { AudioLevel, STRETCH_INPUT, stretch } = await import(
	pathToFileURL(bundle).href
);

test('AudioLevel handles silence, partial blocks, and stereo peak selection', () => {
	const silent = new AudioLevel();
	const zeros = new Float32Array(480);
	for (let i = 0; i < 12; i++) silent.add([zeros], 480, 48000);
	assert.equal(silent.level, 0);
	assert.equal(silent.energy, 0);
	assert.ok(Math.abs(silent.duration - 0.12) < 1e-6);

	// Stereo: left silent, right 0.25, partial 240-frame block (5 ms at 48 kHz).
	const stereo = new AudioLevel();
	const left = new Float32Array(240);
	const right = new Float32Array(240).fill(0.25);
	for (let i = 0; i < 11; i++) stereo.add([left, right], 240, 48000);
	assert.ok(stereo.level > 0.24 && stereo.level < 0.26);
	assert.ok(Number.isFinite(stereo.energy) && stereo.energy > 0);
	assert.ok(Math.abs(stereo.duration - 0.055) < 1e-6);
});

test('stretch preemptive handles silence and refuses old >= length - overlap', () => {
	const silence = new Float32Array(STRETCH_INPUT);
	assert.equal(
		stretch([silence], silence.length, 'preemptive', silence.length, 240),
		null,
	);
	const pre = stretch([silence], silence.length, 'preemptive', 0, 240);
	assert.ok(pre);
	assert.ok(pre.length > silence.length);
	assert.ok(pre.change > 0);
	for (let i = 0; i < pre.length; i++) {
		assert.equal(Number.isFinite(pre.planes[0][i]), true);
	}
});
