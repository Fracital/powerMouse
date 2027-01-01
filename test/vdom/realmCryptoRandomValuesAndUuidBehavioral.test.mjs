import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCrypto() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualCrypto } from './src/realm/mdnStreamsCrypto.ts';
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

test('VirtualCrypto.getRandomValues validates types and quota and randomUUID returns v4 UUIDs', async () => {
	const { VirtualCrypto } = await loadCrypto();
	const crypto = new VirtualCrypto();

	// Integer TypedArrays preserve identity and fill bytes.
	const u8 = new Uint8Array(32);
	assert.equal(crypto.getRandomValues(u8), u8);
	assert.equal(u8.length, 32);
	assert.ok(u8.some((b) => b !== 0));

	// Max quota boundary (65536 bytes) succeeds.
	const max = new Uint8Array(65536);
	assert.equal(crypto.getRandomValues(max), max);

	// Exceeding 65536 bytes throws QuotaExceededError.
	assert.throws(
		() => crypto.getRandomValues(new Uint8Array(65537)),
		(err) => err?.name === 'QuotaExceededError',
	);

	// Float32Array throws TypeMismatchError.
	assert.throws(
		() => crypto.getRandomValues(new Float32Array(4)),
		(err) => err?.name === 'TypeMismatchError',
	);

	// Non-view throws TypeError.
	assert.throws(() => crypto.getRandomValues({}), TypeError);

	// randomUUID produces RFC 4122 v4 UUID strings.
	const uuidRe =
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
	const a = crypto.randomUUID();
	const b = crypto.randomUUID();
	assert.match(a, uuidRe);
	assert.match(b, uuidRe);
	assert.notEqual(a, b);
});
