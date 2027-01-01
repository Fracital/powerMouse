import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBase64() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/base64.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('encodeBase64 and decodeBase64 match Buffer across JS and Buffer threshold sizes', async () => {
	const { encodeBase64, decodeBase64 } = await loadBase64();

	for (const size of [
		0, 1, 2, 3, 47, 48, 49, 64, 127, 128, 129, 256, 512, 4096,
	]) {
		const buf = new Uint8Array(size);
		for (let i = 0; i < size; i++) buf[i] = (i * 73 + 19) & 0xff;
		const expectedB64 = Buffer.from(buf).toString('base64');
		const gotB64 = encodeBase64(buf);
		assert.equal(gotB64, expectedB64, `encode mismatch at ${size}`);

		const decoded = decodeBase64(gotB64);
		assert.equal(decoded instanceof Uint8Array, true);
		assert.equal(decoded.byteOffset, 0);
		assert.equal(decoded.buffer.byteLength, size);
		assert.deepEqual(
			Array.from(decoded),
			Array.from(buf),
			`decode mismatch at ${size}`,
		);
	}
});
