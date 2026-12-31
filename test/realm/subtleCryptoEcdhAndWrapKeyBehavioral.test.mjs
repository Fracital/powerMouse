import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w506-beh-'));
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

test('VirtualSubtleCrypto handles ECDH P-256 agreement and AES-KW wrapKey/unwrapKey', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const subtle = new mod.VirtualCrypto().subtle;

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

		const s1 = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'ECDH', public: bob.publicKey },
				alice.privateKey,
				256,
			),
		);
		const s2 = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'ECDH', public: alice.publicKey },
				bob.privateKey,
				256,
			),
		);
		assert.equal(s1.byteLength, 32);
		assert.deepEqual(s1, s2);

		const kek = await subtle.generateKey(
			{ name: 'AES-KW', length: 256 },
			true,
			['wrapKey', 'unwrapKey'],
		);
		const dek = await subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const wrapped = await subtle.wrapKey('raw', dek, kek, 'AES-KW');
		const unwrapped = await subtle.unwrapKey(
			'raw',
			wrapped,
			kek,
			'AES-KW',
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.deepEqual(
			new Uint8Array(await subtle.exportKey('raw', dek)),
			new Uint8Array(await subtle.exportKey('raw', unwrapped)),
		);
	} finally {
		await cleanup();
	}
});
