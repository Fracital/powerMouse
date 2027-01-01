import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBase64() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { decodeBase64, encodeBase64 } from './src/base64.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('base64 Node Buffer fast path matches Buffer across threshold and padding boundaries', async () => {
	const { decodeBase64, encodeBase64 } = await loadBase64();

	for (const len of [0, 1, 2, 3, 48, 49, 1023, 1024, 1025, 1026, 4097, 65536]) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) bytes[i] = (i * 31 + 17) & 0xff;
		const expectedB64 = Buffer.from(bytes).toString('base64');
		const encoded = encodeBase64(bytes);
		assert.equal(encoded, expectedB64, `encode mismatch at len=${len}`);
		const decoded = decodeBase64(encoded);
		assert.deepEqual(decoded, bytes, `decode mismatch at len=${len}`);
	}

	// Non-zero byteOffset subarray encodes accurately.
	const backing = new Uint8Array(2048);
	for (let i = 0; i < backing.length; i++) backing[i] = i & 0xff;
	const view = backing.subarray(137, 1500);
	const expectedViewB64 = Buffer.from(view).toString('base64');
	assert.equal(encodeBase64(view), expectedViewB64);
	assert.deepEqual(decodeBase64(expectedViewB64), view);
});
