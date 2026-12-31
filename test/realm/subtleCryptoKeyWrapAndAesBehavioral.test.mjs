import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w499-beh-'));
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

test('VirtualCryptoKey freezes metadata and VirtualSubtleCrypto runs AES-GCM and rejects raw keys', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const subtle = crypto.subtle;

		const key = await subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.ok(key instanceof mod.VirtualCryptoKey);
		assert.equal(Object.prototype.toString.call(key), '[object CryptoKey]');
		assert.equal(key.type, 'secret');
		assert.equal(key.extractable, true);
		assert.equal(Object.isFrozen(key.algorithm), true);
		assert.equal(Object.isFrozen(key.usages), true);

		const iv = crypto.getRandomValues(new Uint8Array(12));
		const pt = new TextEncoder().encode('realm-secret');
		const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, pt);
		const dec = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
		assert.equal(new TextDecoder().decode(dec), 'realm-secret');

		const raw = await subtle.exportKey('raw', key);
		assert.equal(raw.byteLength, 32);

		const hostKey = await globalThis.crypto.subtle.generateKey(
			{ name: 'AES-GCM', length: 128 },
			true,
			['encrypt'],
		);
		await assert.rejects(() => subtle.exportKey('raw', hostKey), TypeError);
	} finally {
		await cleanup();
	}
});
