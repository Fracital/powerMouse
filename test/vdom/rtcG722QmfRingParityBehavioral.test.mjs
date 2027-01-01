import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadG722() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { G722Decoder, G722Encoder } from './src/rtc/g722.ts';`,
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

test('G722Decoder mirrored ring QMF is deterministic across wraparound, multiple frames, and reset', async () => {
	const { G722Decoder, G722Encoder } = await loadG722();
	const pcm = new Int16Array(320 * 3);
	for (let i = 0; i < pcm.length; i++) {
		pcm[i] = Math.round(
			Math.sin(i * 0.13) * 18000 + Math.cos(i * 0.041) * 9000,
		);
	}

	const enc = new G722Encoder();
	const encoded = [
		enc.encode(pcm.subarray(0, 320)),
		enc.encode(pcm.subarray(320, 640)),
		enc.encode(pcm.subarray(640, 960)),
	];

	const dec = new G722Decoder();
	const pass1 = encoded.map((b) => dec.decode(b));
	dec.reset();
	const pass2 = encoded.map((b) => dec.decode(b));
	assert.deepEqual(pass2, pass1);

	// Decoding all frames concatenated must match streaming frame-by-frame.
	const allBytes = new Uint8Array(encoded.reduce((n, b) => n + b.length, 0));
	let off = 0;
	for (const b of encoded) {
		allBytes.set(b, off);
		off += b.length;
	}
	dec.reset();
	const joined = dec.decode(allBytes);
	const expected = new Int16Array(joined.length);
	off = 0;
	for (const chunk of pass1) {
		expected.set(chunk, off);
		off += chunk.length;
	}
	assert.deepEqual(joined, expected);
});
