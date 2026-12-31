import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadVaultModules() {
	const outDir = join(
		tmpdir(),
		`stomp-vault-ac-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outAuto = join(outDir, 'AutofillEngine.mjs');
	const outCrypto = join(outDir, 'VaultCrypto.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/vault/AutofillEngine.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outAuto,
		}),
		esbuild.build({
			entryPoints: ['src/vault/VaultCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outCrypto,
		}),
	]);
	const [auto, cryptoMod] = await Promise.all([
		import(pathToFileURL(outAuto).href),
		import(pathToFileURL(outCrypto).href),
	]);
	return {
		auto,
		cryptoMod,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('vault AutofillEngine and VaultCrypto behavioral', async () => {
	const { auto, cryptoMod, cleanup } = await loadVaultModules();
	try {
		// AutofillEngine.getRegistrableDomain
		assert.equal(auto.getRegistrableDomain('127.0.0.1'), '127.0.0.1');
		assert.equal(auto.getRegistrableDomain('[::1]'), '[::1]');
		assert.equal(auto.getRegistrableDomain('localhost'), 'localhost');
		assert.equal(auto.getRegistrableDomain('Sub.Example.COM.'), 'example.com');
		assert.equal(
			auto.getRegistrableDomain('app.example.co.uk'),
			'example.co.uk',
		);
		assert.equal(auto.getRegistrableDomain('a.github.io'), 'a.github.io');

		// AutofillEngine.matchCredentialsForUrl
		const mkLogin = (id, name, uri, match, extra = {}) => ({
			id,
			type: 1, // CipherType.Login
			name,
			favorite: false,
			reprompt: 0,
			deletedDate: null,
			login: { uris: [{ uri, match }] },
			...extra,
		});
		const ciphers = [
			mkLogin('deleted', 'Del', 'https://app.example.com/', 0, {
				deletedDate: '2026-01-01',
			}),
			mkLogin('note', 'Note', 'https://app.example.com/', 0, { type: 2 }),
			mkLogin('never', 'Never', 'https://app.example.com/', 5),
			mkLogin('exact', 'Exact', 'https://app.example.com/login', 3),
			mkLogin('sub', 'Sub', 'https://other.example.com/', 0),
			mkLogin('host', 'Host', 'https://app.example.com/', 1),
			mkLogin('https-only', 'Https', 'https://plain.example.com/', 0),
			mkLogin('prefix', 'Prefix', 'https://app.example.com/log', 2),
			mkLogin('regex', 'Regex', '^https://app\\.example\\.com/login$', 4),
		];
		const matched = auto.matchCredentialsForUrl(
			'https://app.example.com/login',
			ciphers,
		);
		assert.deepEqual(
			matched.map((c) => c.id),
			['exact', 'host', 'prefix', 'regex', 'https-only', 'sub'],
		);
		// Respects neverSaveHosts
		assert.deepEqual(
			auto.matchCredentialsForUrl('https://app.example.com/login', ciphers, [
				'APP.EXAMPLE.COM.',
			]),
			[],
		);
		// Refuses HTTPS -> HTTP downgrade
		assert.deepEqual(
			auto.matchCredentialsForUrl('http://plain.example.com/', ciphers),
			[],
		);
		// Non-http(s) scheme returns empty
		assert.deepEqual(
			auto.matchCredentialsForUrl('ftp://app.example.com/login', ciphers),
			[],
		);

		// VaultCrypto: base64 roundtrip & symmetric key lifecycle
		const sample = new Uint8Array([0, 1, 2, 250, 255]);
		const b64 = cryptoMod.bytesToBase64(sample);
		assert.deepEqual(
			Array.from(cryptoMod.base64ToBytes(`  ${b64}\n`)),
			[0, 1, 2, 250, 255],
		);
		assert.throws(
			() => cryptoMod.symmetricKeyFromBytes(new Uint8Array(16)),
			RangeError,
		);

		const symKey = cryptoMod.generateSymmetricKey();
		const enc = await cryptoMod.encryptString('top-secret', symKey);
		assert.ok(enc.startsWith('2.'));
		assert.equal(await cryptoMod.decryptString(enc, symKey), 'top-secret');

		// Tampered MAC fails decryption
		const [ivPart, ctPart, macPart] = enc.slice(2).split('|');
		const macBytes = cryptoMod.base64ToBytes(macPart);
		macBytes[0] ^= 0xff;
		const tampered = `2.${ivPart}|${ctPart}|${cryptoMod.bytesToBase64(macBytes)}`;
		await assert.rejects(
			() => cryptoMod.decryptString(tampered, symKey),
			/MAC verification failed/,
		);
		await assert.rejects(
			() => cryptoMod.decryptString('1.bad', symKey),
			/expected type 2/,
		);

		// wrapSymmetricKey / unwrapSymmetricKey
		const master = cryptoMod.generateSymmetricKey();
		const wrapped = await cryptoMod.wrapSymmetricKey(symKey, master);
		const unwrapped = await cryptoMod.unwrapSymmetricKey(wrapped, master);
		assert.deepEqual(Array.from(unwrapped.raw), Array.from(symKey.raw));

		// zeroKey zeroes all views
		cryptoMod.zeroKey(unwrapped);
		assert.equal(
			unwrapped.raw.every((b) => b === 0),
			true,
		);

		// base32Decode & generateTotp (RFC 6238)
		assert.throws(() => cryptoMod.base32Decode('   '), /Empty Base32/);
		assert.throws(() => cryptoMod.base32Decode('INVALID!'), /Invalid Base32/);
		assert.deepEqual(
			Array.from(cryptoMod.base32Decode('JBSWY3DPEHPK3PXP')),
			[72, 101, 108, 108, 111, 33, 222, 173, 190, 239],
		);
		const totp = await cryptoMod.generateTotp('JBSWY3DPEHPK3PXP', 59_000);
		assert.equal(totp.digits, 6);
		assert.equal(totp.period, 30);
		assert.equal(totp.code.length, 6);
		assert.match(totp.code, /^\d{6}$/);

		const totpUri = await cryptoMod.generateTotp(
			'otpauth://totp/Test:alice?secret=JBSWY3DPEHPK3PXP&algorithm=SHA256&digits=8&period=60',
			59_000,
		);
		assert.equal(totpUri.digits, 8);
		assert.equal(totpUri.period, 60);
		assert.equal(totpUri.code.length, 8);
	} finally {
		cleanup();
	}
});
