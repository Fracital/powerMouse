import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVaultCrypto() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					deriveMasterKey,
					stretchMasterKey,
					encryptString,
					decryptString,
					generateTotp,
					generatePassword,
					zeroKey,
				} from './src/vault/VaultCrypto.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

// Base32 of ASCII "12345678901234567890" (RFC 6238 Appendix B test secret)
const RFC6238_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('generateTotp matches RFC 6238 SHA-1 8-digit test vectors', async () => {
	const { generateTotp } = await loadVaultCrypto();

	const v1 = await generateTotp(RFC6238_SECRET, 59 * 1000, {
		algorithm: 'SHA-1',
		digits: 8,
		period: 30,
	});
	assert.equal(v1.code, '94287082');
	assert.equal(v1.digits, 8);
	assert.equal(v1.period, 30);

	const v2 = await generateTotp(RFC6238_SECRET, 1111111109 * 1000, {
		algorithm: 'SHA-1',
		digits: 8,
		period: 30,
	});
	assert.equal(v2.code, '07081804');

	const v3 = await generateTotp(
		`otpauth://totp/Example:alice?secret=${RFC6238_SECRET}&algorithm=SHA1&digits=8&period=30`,
		1234567890 * 1000,
	);
	assert.equal(v3.code, '89005924');
});

test('deriveMasterKey, stretchMasterKey, encryptString, and decryptString roundtrip type-2 EncString', async () => {
	const {
		deriveMasterKey,
		stretchMasterKey,
		encryptString,
		decryptString,
		zeroKey,
	} = await loadVaultCrypto();

	const mk1 = await deriveMasterKey(
		'correct-horse',
		'  Alice@Example.COM ',
		10,
	);
	const mk2 = await deriveMasterKey('correct-horse', 'alice@example.com', 10);
	assert.equal(mk1.byteLength, 32);
	assert.deepEqual(mk1, mk2);
	await assert.rejects(() => deriveMasterKey('pw', 'a@b.com', 0), RangeError);

	const sym = await stretchMasterKey(mk1);
	assert.equal(sym.encKey.byteLength, 32);
	assert.equal(sym.macKey.byteLength, 32);
	assert.equal(sym.raw.byteLength, 64);

	const plain = 'vault-secret-payload';
	const enc = await encryptString(plain, sym);
	assert.ok(enc.startsWith('2.'));
	assert.equal(enc.slice(2).split('|').length, 3);
	assert.equal(await decryptString(enc, sym), plain);

	// Flip a byte inside the MAC segment and verify rejection
	const [ivB64, ctB64, macB64] = enc.slice(2).split('|');
	const macBytes = Buffer.from(macB64, 'base64');
	macBytes[0] ^= 0xff;
	const tampered = `2.${ivB64}|${ctB64}|${macBytes.toString('base64')}`;
	await assert.rejects(
		() => decryptString(tampered, sym),
		/MAC verification failed/,
	);

	await assert.rejects(
		() => decryptString('1.invalid', sym),
		/expected type 2/,
	);

	zeroKey(sym);
	assert.equal(
		sym.raw.every((b) => b === 0),
		true,
	);
});

test('generatePassword honors requested length and character classes', async () => {
	const { generatePassword } = await loadVaultCrypto();

	const pw24 = generatePassword({
		length: 24,
		uppercase: true,
		lowercase: true,
		numbers: true,
		symbols: true,
	});
	assert.equal(pw24.length, 24);
	assert.match(pw24, /[A-Z]/);
	assert.match(pw24, /[a-z]/);
	assert.match(pw24, /[0-9]/);

	assert.equal(generatePassword({ length: 1 }).length, 4);
	assert.equal(generatePassword({ length: 500 }).length, 128);
});
