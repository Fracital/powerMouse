import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { sha256Bytes as bytecodeSha256Bytes } from './realm/BytecodeEngine';
				export { sha256Bytes, sha256Hex, digestBytes } from './sha';
			`,
			resolveDir: path.resolve('src'),
			sourcefile: 'shaParityEntry.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('BytecodeEngine re-exports shared src/sha.ts sha256Bytes with exact node:crypto parity', async () => {
	const { bytecodeSha256Bytes, sha256Bytes, sha256Hex, digestBytes } =
		await loadModules();

	assert.equal(bytecodeSha256Bytes, sha256Bytes);

	for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1024, 65536]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) buf[i] = (i * 37 + 13) & 0xff;
		const h = createHash('sha256').update(buf);
		const expectedBytes = new Uint8Array(h.digest());
		const expectedB64 = Buffer.from(expectedBytes).toString('base64');

		assert.deepEqual(bytecodeSha256Bytes(buf), expectedBytes);
		assert.equal(digestBytes('sha256', buf), expectedB64);
	}

	const text = 'hello world \u2603 \u{1f600}';
	const expectedHex = createHash('sha256').update(text, 'utf8').digest('hex');
	assert.equal(
		Buffer.from(bytecodeSha256Bytes(text)).toString('hex'),
		expectedHex,
	);
	assert.equal(sha256Hex(text), expectedHex);
});
