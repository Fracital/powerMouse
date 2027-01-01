import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVaultCrypto() {
	const result = await esbuild.build({
		entryPoints: ['src/vault/VaultCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('bytesToBase64 lookup encoder matches Buffer.toString(base64) across lengths and byte values', async () => {
	const { bytesToBase64, base64ToBytes } = await loadVaultCrypto();

	assert.equal(bytesToBase64(new Uint8Array(0)), '');
	for (const len of [1, 2, 3, 4, 5, 31, 32, 33, 1024, 16384]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			buf[i] = (i * 73 + 19) & 0xff;
		}
		const encoded = bytesToBase64(buf);
		assert.equal(encoded, Buffer.from(buf).toString('base64'), `len=${len}`);
		assert.deepEqual(base64ToBytes(encoded), buf);
	}
});

test('batched CSPRNG in generatePassword and generatePassphrase preserves constraints and length bounds', async () => {
	const { generatePassword, generatePassphrase } = await loadVaultCrypto();

	const pw = generatePassword({ length: 24 });
	assert.equal(pw.length, 24);
	assert.match(pw, /[A-Z]/);
	assert.match(pw, /[a-z]/);
	assert.match(pw, /[0-9]/);
	assert.match(pw, /[^A-Za-z0-9]/);

	const pw64 = generatePassword({ length: 64, symbols: false });
	assert.equal(pw64.length, 64);
	assert.match(pw64, /^[A-Za-z0-9]+$/);

	const phrase = generatePassphrase({
		words: 6,
		separator: '-',
		capitalize: true,
		includeNumber: true,
	});
	const parts = phrase.split('-');
	assert.equal(parts.length, 6);
	assert.match(phrase, /[0-9]/);
	for (const p of parts) {
		assert.match(p, /^[A-Z][a-z]+[0-9]?$/);
	}
});
