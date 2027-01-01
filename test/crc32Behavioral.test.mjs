import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import esbuild from 'esbuild';

async function loadCrc32() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { crc32 } from './src/crc32';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('crc32 slicing-by-4 matches IEEE 802.3 vector and Node zlib.crc32', async () => {
	const { crc32 } = await loadCrc32();
	assert.equal(crc32(new Uint8Array(0)), 0x00000000);
	assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);

	for (const len of [1, 2, 3, 4, 5, 6, 7, 8, 15, 16, 17, 1023, 1024, 16384]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			buf[i] = (i * 73 + 19) & 0xff;
		}
		assert.equal(crc32(buf), zlib.crc32(buf), `mismatch for len=${len}`);
	}
});
