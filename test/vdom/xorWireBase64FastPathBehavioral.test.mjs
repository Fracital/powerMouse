import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/xorWire.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('xorWire base64 fast path matches base64url and round-trips through unbase64 across threshold and padding sizes', async () => {
	const { base64, unbase64 } = await loadModule();

	for (const size of [
		0, 1, 2, 3, 4, 64, 128, 129, 130, 131, 132, 512, 4096, 16384, 65536,
	]) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 13) & 255;
		const encoded = base64(bytes);
		const expected = Buffer.from(bytes).toString('base64url');
		assert.equal(encoded, expected, `encode mismatch at size ${size}`);
		assert.deepEqual(
			unbase64(encoded),
			bytes,
			`round-trip mismatch at size ${size}`,
		);
	}

	// Explicit length shorter than backing buffer
	const big = new Uint8Array(300);
	for (let i = 0; i < big.length; i++) big[i] = i & 255;
	for (const len of [129, 130, 131]) {
		const enc = base64(big, len);
		assert.equal(enc, Buffer.from(big.subarray(0, len)).toString('base64url'));
	}
});
