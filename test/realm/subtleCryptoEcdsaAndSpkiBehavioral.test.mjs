import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w505-beh-'));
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

test('VirtualSubtleCrypto handles ECDSA P-256 keypair export/import and sign/verify', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const subtle = new mod.VirtualCrypto().subtle;

		const pair = await subtle.generateKey(
			{ name: 'ECDSA', namedCurve: 'P-256' },
			true,
			['sign', 'verify'],
		);
		assert.equal(pair.privateKey.type, 'private');
		assert.equal(pair.publicKey.type, 'public');

		const spki = await subtle.exportKey('spki', pair.publicKey);
		const pkcs8 = await subtle.exportKey('pkcs8', pair.privateKey);
		const pub = await subtle.importKey(
			'spki',
			spki,
			{ name: 'ECDSA', namedCurve: 'P-256' },
			true,
			['verify'],
		);
		const priv = await subtle.importKey(
			'pkcs8',
			pkcs8,
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['sign'],
		);

		const msg = new TextEncoder().encode('ecdsa-message');
		const sig = await subtle.sign(
			{ name: 'ECDSA', hash: 'SHA-256' },
			priv,
			msg,
		);
		assert.equal(
			await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, msg),
			true,
		);
		assert.equal(
			await subtle.verify(
				{ name: 'ECDSA', hash: 'SHA-256' },
				pub,
				sig,
				new TextEncoder().encode('tampered'),
			),
			false,
		);
	} finally {
		await cleanup();
	}
});
