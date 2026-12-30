import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadCrypto() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w396-beh-'));
	const out = path.join(dir, 'crypto.mjs');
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

test('VirtualSubtleCrypto AES-GCM encrypt/decrypt, JWK round-trip, and wrap/unwrap', async () => {
	const { mod, cleanup } = await loadCrypto();
	try {
		const crypto = new mod.VirtualCrypto();
		const subtle = crypto.subtle;
		assert.equal(
			Object.prototype.toString.call(subtle),
			'[object SubtleCrypto]',
		);

		const key = await subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
		);
		assert.ok(key instanceof mod.VirtualCryptoKey);
		assert.equal(Object.prototype.toString.call(key), '[object CryptoKey]');
		assert.equal(Object.isFrozen(key.algorithm), true);
		assert.equal(Object.isFrozen(key.usages), true);

		const iv = crypto.getRandomValues(new Uint8Array(12));
		const plaintext = new TextEncoder().encode('stomp-secret-payload');
		const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
		const pt = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
		assert.equal(new TextDecoder().decode(pt), 'stomp-secret-payload');

		const jwk = await subtle.exportKey('jwk', key);
		assert.equal(jwk.kty, 'oct');
		const reimported = await subtle.importKey(
			'jwk',
			jwk,
			{ name: 'AES-GCM' },
			true,
			['encrypt', 'decrypt'],
		);
		const pt2 = await subtle.decrypt({ name: 'AES-GCM', iv }, reimported, ct);
		assert.equal(new TextDecoder().decode(pt2), 'stomp-secret-payload');

		const wrapIv = crypto.getRandomValues(new Uint8Array(12));
		const wrapped = await subtle.wrapKey('raw', reimported, key, {
			name: 'AES-GCM',
			iv: wrapIv,
		});
		const unwrapped = await subtle.unwrapKey(
			'raw',
			wrapped,
			key,
			{ name: 'AES-GCM', iv: wrapIv },
			{ name: 'AES-GCM' },
			true,
			['decrypt'],
		);
		const pt3 = await subtle.decrypt({ name: 'AES-GCM', iv }, unwrapped, ct);
		assert.equal(new TextDecoder().decode(pt3), 'stomp-secret-payload');

		// Rejects raw host CryptoKey objects rather than VirtualCryptoKey.
		const hostKey = await globalThis.crypto.subtle.generateKey(
			{ name: 'AES-GCM', length: 128 },
			false,
			['encrypt'],
		);
		await assert.rejects(
			() => subtle.encrypt({ name: 'AES-GCM', iv }, hostKey, plaintext),
			TypeError,
		);
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto ECDSA sign/verify, ECDH deriveBits/deriveKey, and PBKDF2', async () => {
	const { mod, cleanup } = await loadCrypto();
	try {
		const subtle = new mod.VirtualCrypto().subtle;
		const ecSign = await subtle.generateKey(
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['sign', 'verify'],
		);
		assert.equal(ecSign.publicKey.type, 'public');
		assert.equal(ecSign.privateKey.type, 'private');

		const msg = new TextEncoder().encode('verify-me');
		const sig = await subtle.sign(
			{ name: 'ECDSA', hash: 'SHA-256' },
			ecSign.privateKey,
			msg,
		);
		assert.equal(
			await subtle.verify(
				{ name: 'ECDSA', hash: 'SHA-256' },
				ecSign.publicKey,
				sig,
				msg,
			),
			true,
		);
		const tampered = new TextEncoder().encode('tampered!');
		assert.equal(
			await subtle.verify(
				{ name: 'ECDSA', hash: 'SHA-256' },
				ecSign.publicKey,
				sig,
				tampered,
			),
			false,
		);

		const alice = await subtle.generateKey(
			{ name: 'ECDH', namedCurve: 'P-256' },
			false,
			['deriveBits', 'deriveKey'],
		);
		const bob = await subtle.generateKey(
			{ name: 'ECDH', namedCurve: 'P-256' },
			false,
			['deriveBits'],
		);
		const bitsA = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'ECDH', public: bob.publicKey },
				alice.privateKey,
				256,
			),
		);
		const bitsB = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'ECDH', public: alice.publicKey },
				bob.privateKey,
				256,
			),
		);
		assert.deepEqual(bitsA, bitsB);

		const basePw = await subtle.importKey(
			'raw',
			new TextEncoder().encode('pw'),
			'PBKDF2',
			false,
			['deriveKey'],
		);
		const derived = await subtle.deriveKey(
			{
				name: 'PBKDF2',
				salt: new Uint8Array([1, 2, 3, 4]),
				iterations: 1000,
				hash: 'SHA-256',
			},
			basePw,
			{ name: 'AES-GCM', length: 128 },
			true,
			['encrypt'],
		);
		assert.equal(derived.algorithm.name, 'AES-GCM');
		assert.equal(derived.algorithm.length, 128);
	} finally {
		await cleanup();
	}
});
