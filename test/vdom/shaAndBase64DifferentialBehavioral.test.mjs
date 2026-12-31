import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { decodeBase64, encodeBase64 } from './src/base64.ts';
			export { digest, digestBytes, sha256Hex } from './src/sha.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { decodeBase64, digest, digestBytes, encodeBase64, sha256Hex } = mod;

describe('src/sha.ts and src/base64.ts differential behavioral', () => {
	test('sha256Hex, digest, and digestBytes match node:crypto across block boundaries', () => {
		const lengths = [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000];
		for (const len of lengths) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 73 + 19) & 0xff;
			for (const alg of ['sha256', 'sha384', 'sha512']) {
				const expected = crypto.createHash(alg).update(bytes).digest('base64');
				assert.equal(
					digestBytes(alg, bytes),
					expected,
					`${alg} mismatch at len=${len}`,
				);
			}
		}

		for (const text of [
			'',
			'hello',
			'caf\u00e9',
			'\u65e5\u672c\u8a9e\u{1f600}',
		]) {
			assert.equal(
				sha256Hex(text),
				crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
			);
			for (const alg of ['sha256', 'sha384', 'sha512']) {
				assert.equal(
					digest(alg, text),
					crypto.createHash(alg).update(text, 'utf8').digest('base64'),
				);
			}
		}
	});

	test('encodeBase64 and decodeBase64 match Buffer across sizes and high bytes', () => {
		for (const len of [0, 1, 2, 3, 4, 55, 56, 64, 1000, 4097]) {
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) bytes[i] = (i * 41 + 7) & 0xff;
			const encoded = encodeBase64(bytes);
			assert.equal(encoded, Buffer.from(bytes).toString('base64'));
			assert.deepEqual(decodeBase64(encoded), bytes);
		}
	});
});
