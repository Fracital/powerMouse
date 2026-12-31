import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w503-beh-'));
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

test('VirtualSubtleCrypto handles SHA-256 digest and HMAC sign/verify round-trip', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const subtle = crypto.subtle;

		const emptyHash = await subtle.digest('SHA-256', new Uint8Array(0));
		const hex = Array.from(new Uint8Array(emptyHash))
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');
		assert.equal(
			hex,
			'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
		);

		const keyData = new TextEncoder().encode('hmac-secret-key');
		const key = await subtle.importKey(
			'raw',
			keyData,
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign', 'verify'],
		);
		assert.equal(key.extractable, false);

		const msg = new TextEncoder().encode('payload-1');
		const sig = await subtle.sign('HMAC', key, msg);
		assert.equal(await subtle.verify('HMAC', key, sig, msg), true);
		assert.equal(
			await subtle.verify(
				'HMAC',
				key,
				sig,
				new TextEncoder().encode('payload-2'),
			),
			false,
		);

		const jwkKey = await subtle.generateKey(
			{ name: 'HMAC', hash: 'SHA-256', length: 256 },
			true,
			['sign'],
		);
		const jwk = await subtle.exportKey('jwk', jwkKey);
		assert.equal(jwk.kty, 'oct');
		assert.equal(jwk.alg, 'HS256');
	} finally {
		await cleanup();
	}
});
