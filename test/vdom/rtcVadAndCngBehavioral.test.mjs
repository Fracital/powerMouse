import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-vad-cng-entry.mjs`;
const bundle = `${outDir}rtc-vad-cng.mjs`;

writeFileSync(
	entry,
	`export { s16, normW32, divW32W16, energy } from ${JSON.stringify(`${root}src/rtc/vad.ts`)};
export { ComfortNoiseEncoder } from ${JSON.stringify(`${root}src/rtc/cng.ts`)};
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

const { s16, normW32, divW32W16, energy, ComfortNoiseEncoder } = await import(
	pathToFileURL(bundle).href
);

test('vad fixed-point math helpers preserve 16-bit and 32-bit bounds', () => {
	assert.equal(s16(0), 0);
	assert.equal(s16(32767), 32767);
	assert.equal(s16(32768), -32768);
	assert.equal(s16(-32769), 32767);

	assert.equal(normW32(0), 0);
	assert.equal(normW32(1), 30);
	assert.equal(normW32(0x40000000), 0);

	assert.equal(divW32W16(100, 10), 10);
	assert.equal(divW32W16(100, 0), 0x7fffffff);

	const silence = new Int16Array(160);
	assert.equal(energy(silence, silence.length), 0);

	const loud = new Int16Array(160).fill(1000);
	assert.ok(energy(loud, loud.length) > 0);
});

test('ComfortNoiseEncoder enforces bounds and produces bounded SID bytes', () => {
	assert.throws(() => new ComfortNoiseEncoder(8000, 100, 0), RangeError);
	assert.throws(() => new ComfortNoiseEncoder(8000, 100, 13), RangeError);

	const enc = new ComfortNoiseEncoder(8000, 100, 8);
	assert.throws(() => enc.encode(new Int16Array(641), true), RangeError);

	const silence = new Int16Array(80);
	const sid = enc.encode(silence, true);
	assert.ok(sid instanceof Uint8Array);
	assert.equal(sid.length, 9);
	assert.ok(sid[0] <= 127);

	enc.reset();
	assert.equal(enc.msSinceSid, 0);
	assert.equal(enc.energy, 0);
});
