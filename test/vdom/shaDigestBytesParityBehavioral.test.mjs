import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadSha() {
	const entry = path.resolve('src/sha.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { digest, digestBytes } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/sha.ts digestBytes parity with node:crypto', () => {
	it('matches node:crypto for sha256, sha384, and sha512 across empty, short, emoji, block boundaries, and 1000B', async () => {
		const { digest, digestBytes } = await loadSha();
		const enc = new TextEncoder();
		const inputs = [
			enc.encode(''),
			enc.encode('abc'),
			enc.encode('caf\u00e9 \u{1f600}'),
			new Uint8Array(55).map((_, i) => i & 0xff),
			new Uint8Array(56).map((_, i) => (i * 3) & 0xff),
			new Uint8Array(64).map((_, i) => (i * 7 + 1) & 0xff),
			new Uint8Array(111).map((_, i) => (i * 11) & 0xff),
			new Uint8Array(112).map((_, i) => (i * 13) & 0xff),
			new Uint8Array(128).map((_, i) => (i * 17) & 0xff),
			new Uint8Array(1000).map((_, i) => (i * 31 + 5) & 0xff),
		];

		for (const alg of ['sha256', 'sha384', 'sha512']) {
			for (const buf of inputs) {
				const expected = crypto.createHash(alg).update(buf).digest('base64');
				assert.equal(
					digestBytes(alg, buf),
					expected,
					`${alg} mismatch at length ${buf.length}`,
				);
			}
		}

		assert.equal(
			digest('sha256', 'hello'),
			crypto.createHash('sha256').update('hello').digest('base64'),
		);
	});
});
