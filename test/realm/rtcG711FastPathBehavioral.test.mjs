import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-g711-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						alawDecode,
						alawEncode,
						g711Decode,
						g711Encode,
						ulawDecode,
						ulawEncode,
					} from './src/rtc/g711.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

const BIAS = 0x84;
const CLIP = 32635;
const SEGMENT_END = [0x1f, 0x3f, 0x7f, 0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff];

function refUlawEncode(sample) {
	const sign = sample < 0 ? 0x80 : 0;
	if (sign) sample = -sample;
	if (sample > CLIP) sample = CLIP;
	sample += BIAS;
	let exponent = 7;
	for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1)
		exponent--;
	const mantissa = (sample >> (exponent + 3)) & 0x0f;
	return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

function refAlawEncode(sample) {
	let value = sample >> 3;
	let mask = 0xd5;
	if (value < 0) {
		mask = 0x55;
		value = -value - 1;
	}
	let segment = 0;
	while (segment < 8 && value > SEGMENT_END[segment]) segment++;
	if (segment >= 8) return 0x7f ^ mask;
	const low = segment < 2 ? (value >> 1) & 0x0f : (value >> segment) & 0x0f;
	return ((segment << 4) | low) ^ mask;
}

test('g711 ulawEncode and alawEncode match reference bit-for-bit for all 65536 int16 samples', async () => {
	const { mod, dir } = await loadModule();
	try {
		for (let s = -32768; s <= 32767; s++) {
			assert.equal(
				mod.ulawEncode(s),
				refUlawEncode(s),
				`ulaw mismatch at ${s}`,
			);
			assert.equal(
				mod.alawEncode(s),
				refAlawEncode(s),
				`alaw mismatch at ${s}`,
			);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('g711Encode and g711Decode clamp out-of-range floats and round-trip PCMU/PCMA', async () => {
	const { mod, dir } = await loadModule();
	try {
		const samples = new Float32Array([-2, -0.5, 0, 0.5, 2]);
		const pcmu = mod.g711Encode('PCMU', samples);
		const pcma = mod.g711Encode('PCMA', samples);
		assert.equal(pcmu[0], mod.ulawEncode(-32768));
		assert.equal(pcmu[4], mod.ulawEncode(32767));
		assert.equal(pcma[0], mod.alawEncode(-32768));
		assert.equal(pcma[4], mod.alawEncode(32767));

		const backU = mod.g711Decode('PCMU', pcmu);
		const backA = mod.g711Decode('PCMA', pcma);
		assert.equal(backU.length, 5);
		assert.equal(backA.length, 5);
		assert.ok(Math.abs(backU[1] - -0.5) < 0.05);
		assert.ok(Math.abs(backA[3] - 0.5) < 0.05);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
