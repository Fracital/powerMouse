import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w518-beh-'));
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

test('VirtualSubtleCrypto handles RSA-PSS sign/verify, JWK round-trip, and ECDH deriveBits', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const subtle = new mod.VirtualCrypto().subtle;
		const data = new TextEncoder().encode('rsa-pss-payload');

		const pssPair = await subtle.generateKey(
			{
				name: 'RSA-PSS',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify'],
		);

		const sig = await subtle.sign(
			{ name: 'RSA-PSS', saltLength: 32 },
			pssPair.privateKey,
			data,
		);
		assert.ok(sig instanceof ArrayBuffer);
		assert.equal(sig.byteLength, 256);

		assert.equal(
			await subtle.verify(
				{ name: 'RSA-PSS', saltLength: 32 },
				pssPair.publicKey,
				sig,
				data,
			),
			true,
		);

		// Tampered data must fail verification.
		const tampered = new Uint8Array(data);
		tampered[0] ^= 1;
		assert.equal(
			await subtle.verify(
				{ name: 'RSA-PSS', saltLength: 32 },
				pssPair.publicKey,
				sig,
				tampered,
			),
			false,
		);

		// Export/import public key as JWK and verify the original signature.
		const jwk = await subtle.exportKey('jwk', pssPair.publicKey);
		assert.equal(jwk.kty, 'RSA');
		assert.equal(jwk.alg, 'PS256');
		const importedPub = await subtle.importKey(
			'jwk',
			jwk,
			{ name: 'RSA-PSS', hash: 'SHA-256' },
			true,
			['verify'],
		);
		assert.equal(
			await subtle.verify(
				{ name: 'RSA-PSS', saltLength: 32 },
				importedPub,
				sig,
				data,
			),
			true,
		);

		// Non-extractable key rejects exportKey.
		const nonExt = await subtle.generateKey(
			{ name: 'HMAC', hash: 'SHA-256', length: 256 },
			false,
			['sign'],
		);
		await assert.rejects(() => subtle.exportKey('raw', nonExt));

		// ECDH P-256 deriveBits produces identical 256-bit secrets on both peers.
		const alice = await subtle.generateKey(
			{ name: 'ECDH', namedCurve: 'P-256' },
			true,
			['deriveBits'],
		);
		const bob = await subtle.generateKey(
			{ name: 'ECDH', namedCurve: 'P-256' },
			true,
			['deriveBits'],
		);
		const bitsA = await subtle.deriveBits(
			{ name: 'ECDH', public: bob.publicKey },
			alice.privateKey,
			256,
		);
		const bitsB = await subtle.deriveBits(
			{ name: 'ECDH', public: alice.publicKey },
			bob.privateKey,
			256,
		);
		assert.equal(bitsA.byteLength, 32);
		assert.deepEqual(new Uint8Array(bitsA), new Uint8Array(bitsB));
	} finally {
		await cleanup();
	}
});
