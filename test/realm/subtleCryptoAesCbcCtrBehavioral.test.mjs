import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w512-beh-'));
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

test('VirtualSubtleCrypto handles AES-CBC and AES-CTR encrypt/decrypt round-trips', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const subtle = crypto.subtle;
		const pt = new TextEncoder().encode('stream-cipher-block-data');

		const cbcKey = await subtle.generateKey(
			{ name: 'AES-CBC', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const iv = crypto.getRandomValues(new Uint8Array(16));
		const cbcCt = await subtle.encrypt({ name: 'AES-CBC', iv }, cbcKey, pt);
		const cbcPt = await subtle.decrypt({ name: 'AES-CBC', iv }, cbcKey, cbcCt);
		assert.equal(new TextDecoder().decode(cbcPt), 'stream-cipher-block-data');

		const ctrKey = await subtle.generateKey(
			{ name: 'AES-CTR', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const counter = crypto.getRandomValues(new Uint8Array(16));
		const ctrCt = await subtle.encrypt(
			{ name: 'AES-CTR', counter, length: 64 },
			ctrKey,
			pt,
		);
		const ctrPt = await subtle.decrypt(
			{ name: 'AES-CTR', counter, length: 64 },
			ctrKey,
			ctrCt,
		);
		assert.equal(new TextDecoder().decode(ctrPt), 'stream-cipher-block-data');

		// Defensive copy: mutating caller's exported JWK does not affect subsequent export
		const jwk1 = await subtle.exportKey('jwk', cbcKey);
		jwk1.k = 'tampered';
		const jwk2 = await subtle.exportKey('jwk', cbcKey);
		assert.notEqual(jwk2.k, 'tampered');
	} finally {
		await cleanup();
	}
});
