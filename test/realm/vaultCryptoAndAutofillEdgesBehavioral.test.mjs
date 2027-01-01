import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVaultCrypto() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/vault/VaultCrypto.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VaultCrypto: base64 roundtrip, PBKDF2 validation, and master key derivation', async () => {
	const mod = await loadVaultCrypto();

	const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
	const b64 = mod.bytesToBase64(sample);
	assert.deepEqual(mod.base64ToBytes(`  ${b64}\n`), sample);

	await assert.rejects(
		() => mod.deriveMasterKey('pw', 'user@example.com', 0),
		RangeError,
	);
	await assert.rejects(
		() => mod.deriveMasterKey('pw', 'user@example.com', 1.5),
		RangeError,
	);

	// email is trimmed and lowercased for salt normalization
	const k1 = await mod.deriveMasterKey('correct horse', 'User@Example.COM', 10);
	const k2 = await mod.deriveMasterKey(
		'correct horse',
		' user@example.com ',
		10,
	);
	assert.equal(k1.byteLength, 32);
	assert.deepEqual(k1, k2);

	const hash1 = await mod.deriveMasterPasswordHash(k1, 'correct horse', 1);
	const hash2 = await mod.deriveMasterPasswordHash(k2, 'correct horse', 1);
	assert.equal(hash1, hash2);
	assert.equal(mod.base64ToBytes(hash1).byteLength, 32);
	await assert.rejects(
		() => mod.deriveMasterPasswordHash(k1, 'correct horse', 0),
		RangeError,
	);
});
