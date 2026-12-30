import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rtc-dsp-md5-entry.mjs`;
const bundle = `${outDir}rtc-dsp-md5.mjs`;

writeFileSync(
	entry,
	`export { STRETCH_INPUT, expandLagOf, stretch } from ${JSON.stringify(`${root}src/rtc/stretch.ts`)};
export { ulawEncode, ulawDecode, alawEncode, alawDecode, g711Encode, g711Decode } from ${JSON.stringify(`${root}src/rtc/g711.ts`)};
export { md5 } from ${JSON.stringify(`${root}src/rtc/md5.ts`)};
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

const {
	STRETCH_INPUT,
	expandLagOf,
	stretch,
	ulawEncode,
	ulawDecode,
	alawEncode,
	alawDecode,
	g711Encode,
	g711Decode,
	md5,
} = await import(pathToFileURL(bundle).href);

const toHex = (bytes) =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

test('stretch handles short input, silence, and periodic signals without NaN/Infinity', () => {
	const short = new Float32Array(100);
	assert.equal(stretch([short], short.length, 'accelerate', 0, 0), null);

	const silence = new Float32Array(STRETCH_INPUT);
	const accSilence = stretch([silence], silence.length, 'accelerate', 0, 240);
	assert.ok(accSilence);
	assert.ok(accSilence.length < silence.length);
	for (let i = 0; i < accSilence.length; i++) {
		assert.equal(Number.isFinite(accSilence.planes[0][i]), true);
	}

	// Periodic 200 Hz sine at 48 kHz (period = 240 samples)
	const sine = new Float32Array(STRETCH_INPUT);
	for (let i = 0; i < sine.length; i++) {
		sine[i] = 0.5 * Math.sin((2 * Math.PI * 200 * i) / 48000);
	}
	const accSine = stretch([sine], sine.length, 'accelerate', 0, 240);
	assert.ok(accSine);
	assert.ok(accSine.length < sine.length);
	assert.ok(accSine.change < 0);

	const preSine = stretch([sine], sine.length, 'preemptive', 0, 240);
	assert.ok(preSine);
	assert.ok(preSine.length > sine.length);
	assert.ok(preSine.change > 0);

	const lag = expandLagOf(sine);
	assert.equal(Number.isFinite(lag.longest), true);
	assert.ok(lag.longest > 0);
	assert.ok(lag.lags.length > 0);
	assert.equal(Number.isFinite(lag.alike), true);
});

test('g711 PCMU and PCMA encode/decode preserve bounds and handle empty arrays', () => {
	assert.equal(g711Encode('PCMU', new Float32Array(0)).length, 0);
	assert.equal(g711Decode('PCMU', new Uint8Array(0)).length, 0);
	assert.equal(g711Encode('PCMA', new Float32Array(0)).length, 0);
	assert.equal(g711Decode('PCMA', new Uint8Array(0)).length, 0);

	for (const law of ['PCMU', 'PCMA']) {
		const samples = new Float32Array([-2, -1, -0.5, 0, 0.5, 1, 2]);
		const encoded = g711Encode(law, samples);
		assert.equal(encoded.length, samples.length);
		const decoded = g711Decode(law, encoded);
		assert.equal(decoded.length, samples.length);
		for (let i = 0; i < decoded.length; i++) {
			assert.equal(Number.isFinite(decoded[i]), true);
			assert.ok(decoded[i] >= -1.01 && decoded[i] <= 1.01);
		}
	}

	assert.equal(Math.abs(ulawDecode(ulawEncode(0))), 0);
	assert.equal(Math.abs(alawDecode(alawEncode(0))), 8);
});

test('md5 matches RFC 1321 vectors and node crypto across multi-block inputs', () => {
	const enc = new TextEncoder();
	assert.equal(
		toHex(md5(new Uint8Array(0))),
		'd41d8cd98f00b204e9800998ecf8427e',
	);
	assert.equal(
		toHex(md5(enc.encode('abc'))),
		'900150983cd24fb0d6963f7d28e17f72',
	);

	const big = enc.encode('stomp-rtc-md5-'.repeat(20));
	assert.equal(toHex(md5(big)), createHash('md5').update(big).digest('hex'));
});
