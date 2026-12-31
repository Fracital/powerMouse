import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w511-beh-'));
	const out = path.join(dir, 'sc.mjs');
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

test('VirtualSubtleCrypto handles RSA-OAEP encrypt/decrypt and RSASSA-PKCS1-v1_5 sign/verify', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const subtle = new mod.VirtualCrypto().subtle;

		const encPair = await subtle.generateKey(
			{
				name: 'RSA-OAEP',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['encrypt', 'decrypt'],
		);
		const msg = new TextEncoder().encode('rsa-oaep-secret');
		const ct = await subtle.encrypt(
			{ name: 'RSA-OAEP' },
			encPair.publicKey,
			msg,
		);
		const pt = await subtle.decrypt(
			{ name: 'RSA-OAEP' },
			encPair.privateKey,
			ct,
		);
		assert.equal(new TextDecoder().decode(pt), 'rsa-oaep-secret');

		const sigPair = await subtle.generateKey(
			{
				name: 'RSASSA-PKCS1-v1_5',
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: 'SHA-256',
			},
			true,
			['sign', 'verify'],
		);
		const sig = await subtle.sign('RSASSA-PKCS1-v1_5', sigPair.privateKey, msg);
		assert.equal(
			await subtle.verify('RSASSA-PKCS1-v1_5', sigPair.publicKey, sig, msg),
			true,
		);
		assert.equal(
			await subtle.verify(
				'RSASSA-PKCS1-v1_5',
				sigPair.publicKey,
				sig,
				new TextEncoder().encode('bad'),
			),
			false,
		);
	} finally {
		await cleanup();
	}
});
