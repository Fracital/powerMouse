import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { encodeBase64, decodeBase64 } from './src/base64.ts';
			export { bytesToBase64, base64ToBytes } from './src/vault/VaultCrypto.ts';
			export { createDataURI, parseDataURI } from './src/routeURL.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { bytesToBase64, base64ToBytes, createDataURI, parseDataURI } =
	await import(
		`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
	);

test('shared encodeBase64/decodeBase64 match Buffer across 0B to 65536B and unaligned slices', () => {
	const sizes = [0, 1, 2, 3, 4, 256, 9663, 65536];
	for (const size of sizes) {
		const backing = new Uint8Array(size + 5);
		for (let i = 0; i < backing.length; i++) backing[i] = (i * 73 + 19) & 0xff;
		const view = backing.subarray(3, 3 + size);
		const expected = Buffer.from(view).toString('base64');
		const actual = bytesToBase64(view);
		assert.equal(actual, expected, `encode mismatch at size=${size}`);
		assert.deepEqual(base64ToBytes(actual), view, `decode mismatch at ${size}`);
	}

	assert.deepEqual(
		base64ToBytes('  AQID  '),
		new Uint8Array([1, 2, 3]),
		'base64ToBytes trims surrounding whitespace',
	);

	const uri = createDataURI({
		attributes: ['base64'],
		mime: 'text/plain',
		data: 'hello world!',
	});
	assert.equal(uri, 'data:text/plain;base64,aGVsbG8gd29ybGQh');
	assert.deepEqual(parseDataURI(uri.slice(5)), {
		attributes: ['base64'],
		mime: 'text/plain',
		data: 'hello world!',
	});
});
