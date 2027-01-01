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

test('VirtualSubtleCrypto.digest matches node:crypto for SHA-1/256/384/512', async () => {
	const { VirtualSubtleCrypto } = await loadCrypto();
	const subtle = new VirtualSubtleCrypto();
	const input = new TextEncoder().encode('stomp subtle crypto digest check');

	for (const [alg, nodeAlg] of [
		['SHA-1', 'sha1'],
		['SHA-256', 'sha256'],
		['SHA-384', 'sha384'],
		['SHA-512', 'sha512'],
	]) {
		const actual = new Uint8Array(await subtle.digest(alg, input));
		const expected = new Uint8Array(createHash(nodeAlg).update(input).digest());
		assert.deepEqual(actual, expected, `${alg} digest mismatch`);
	}
});

test('VirtualSubtleCrypto importKey/exportKey raw and jwk HMAC roundtrip', async () => {
	const { VirtualSubtleCrypto } = await loadCrypto();
	const subtle = new VirtualSubtleCrypto();
	const rawKey = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff);

	const key = await subtle.importKey(
		'raw',
		rawKey,
		{ name: 'HMAC', hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);

	const exportedRaw = new Uint8Array(await subtle.exportKey('raw', key));
	assert.deepEqual(exportedRaw, rawKey);

	const jwk = await subtle.exportKey('jwk', key);
	assert.equal(jwk.kty, 'oct');
	assert.equal(jwk.alg, 'HS256');
	assert.equal(jwk.ext, true);

	const reimported = await subtle.importKey(
		'jwk',
		jwk,
		{ name: 'HMAC', hash: 'SHA-256' },
		true,
		['sign', 'verify'],
	);
	const reExportedRaw = new Uint8Array(
		await subtle.exportKey('raw', reimported),
	);
	assert.deepEqual(reExportedRaw, rawKey);
});
