import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w519-beh-'));
	const out = path.join(dir, 'streams-crypto.mjs');
	await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualSubtleCrypto enforces AES-GCM additionalData/tagLength and RSA-OAEP label', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const subtle = crypto.subtle;
		const plaintext = new TextEncoder().encode('authenticated-message');

		const aesKey = await subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.equal(aesKey.type, 'secret');
		assert.equal(aesKey.extractable, true);
		assert.deepEqual(aesKey.usages, ['encrypt', 'decrypt']);

		const iv = crypto.getRandomValues(new Uint8Array(12));
		const aad = new TextEncoder().encode('header-v1');
		const ct = await subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: aad, tagLength: 96 },
			aesKey,
			plaintext,
		);
		// 96-bit auth tag adds exactly 12 bytes.
		assert.equal(ct.byteLength, plaintext.byteLength + 12);

		const pt = await subtle.decrypt(
			{ name: 'AES-GCM', iv, additionalData: aad, tagLength: 96 },
			aesKey,
			ct,
		);
		assert.deepEqual(new Uint8Array(pt), plaintext);

		// Wrong additionalData fails decryption.
		const wrongAad = new TextEncoder().encode('header-v2');
		await assert.rejects(() =>
			subtle.decrypt(
				{ name: 'AES-GCM', iv, additionalData: wrongAad, tagLength: 96 },
				aesKey,
				ct,
			),
		);

		// Flipped ciphertext byte fails decryption.
		const badCt = new Uint8Array(ct);
		badCt[0] ^= 0xff;
		await assert.rejects(() =>
			subtle.decrypt(
				{ name: 'AES-GCM', iv, additionalData: aad, tagLength: 96 },
				aesKey,
				badCt,
			),
		);

		// RSA-OAEP with label: matching label decrypts, mismatched label rejects.
		const rsaPair = await subtle.generateKey(
			{
				name: 'RSA-OAEP',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['encrypt', 'decrypt'],
		);
		const label = new TextEncoder().encode('ctx-label');
		const wrongLabel = new TextEncoder().encode('other-label');
		const rsaCt = await subtle.encrypt(
			{ name: 'RSA-OAEP', label },
			rsaPair.publicKey,
			plaintext,
		);
		const rsaPt = await subtle.decrypt(
			{ name: 'RSA-OAEP', label },
			rsaPair.privateKey,
			rsaCt,
		);
		assert.deepEqual(new Uint8Array(rsaPt), plaintext);
		await assert.rejects(() =>
			subtle.decrypt(
				{ name: 'RSA-OAEP', label: wrongLabel },
				rsaPair.privateKey,
				rsaCt,
			),
		);

		// Foreign key object is rejected by unwrapHostCryptoKey.
		await assert.rejects(
			() => subtle.encrypt({ name: 'AES-GCM', iv }, {}, plaintext),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});
