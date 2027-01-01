import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCrypto() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualSubtleCrypto } from './src/realm/mdnStreamsCrypto.ts';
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

test('VirtualSubtleCrypto.digest isolates input and returns distinct fresh ArrayBuffers matching node:crypto', async () => {
	const { VirtualSubtleCrypto } = await loadCrypto();
	const subtle = new VirtualSubtleCrypto();

	const input = new Uint8Array(65536).map((_, i) => i & 0xff);
	const expected = new Uint8Array(createHash('sha256').update(input).digest());

	// Two calls return distinct ArrayBuffers with identical digests.
	const out1 = await subtle.digest('SHA-256', input);
	const out2 = await subtle.digest('SHA-256', input);
	assert.notEqual(out1, out2);
	assert.notEqual(out1, input.buffer);
	assert.deepEqual(new Uint8Array(out1), expected);
	assert.deepEqual(new Uint8Array(out2), expected);

	// Mutating out1 does not affect out2.
	new Uint8Array(out1)[0] ^= 0xff;
	assert.deepEqual(new Uint8Array(out2), expected);

	// Mutating input immediately after calling digest does not affect the result.
	const mutable = new Uint8Array([1, 2, 3, 4]);
	const expectedMutable = new Uint8Array(
		createHash('sha256').update(mutable).digest(),
	);
	const pending = subtle.digest('SHA-256', mutable);
	mutable[0] = 99;
	assert.deepEqual(new Uint8Array(await pending), expectedMutable);
});
