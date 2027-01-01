import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadG711() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				alawDecode,
				alawEncode,
				g711Decode,
				g711Encode,
				ulawDecode,
				ulawEncode,
			} from './src/rtc/g711.ts';`,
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

test('g711Decode LUTs match ulawDecode and alawDecode bit-for-bit across all 256 byte values', async () => {
	const { alawDecode, g711Decode, ulawDecode } = await loadG711();
	const bytes = new Uint8Array(256);
	for (let i = 0; i < 256; i++) bytes[i] = i;

	const pcmu = g711Decode('PCMU', bytes);
	const pcma = g711Decode('PCMA', bytes);
	const refMu = new Float32Array(256);
	const refA = new Float32Array(256);
	for (let i = 0; i < 256; i++) {
		refMu[i] = ulawDecode(i) / 32768;
		refA[i] = alawDecode(i) / 32768;
	}
	assert.deepEqual(pcmu, refMu);
	assert.deepEqual(pcma, refA);

	// Second call reuses the populated LUT with identical output.
	assert.deepEqual(g711Decode('PCMU', bytes), refMu);
	assert.deepEqual(g711Decode('PCMA', bytes), refA);
});

test('g711Encode clamps out-of-range samples and matches scalar encoders', async () => {
	const { alawEncode, g711Encode, ulawEncode } = await loadG711();
	const samples = new Float32Array([-1.5, -1, -0.5, 0, 0.5, 1, 1.5]);

	const pcmu = g711Encode('PCMU', samples);
	const pcma = g711Encode('PCMA', samples);
	for (let i = 0; i < samples.length; i++) {
		const scaled = Math.round(samples[i] * 32767);
		const clamped = scaled > 32767 ? 32767 : scaled < -32768 ? -32768 : scaled;
		assert.equal(pcmu[i], ulawEncode(clamped));
		assert.equal(pcma[i], alawEncode(clamped));
	}
});
