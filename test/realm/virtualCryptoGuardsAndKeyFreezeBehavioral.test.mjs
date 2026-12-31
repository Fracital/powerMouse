import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w593-beh-'));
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

test('VirtualCrypto enforces getRandomValues guards, isolates subarray writes, and generates v4 UUIDs', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		assert.equal(Object.prototype.toString.call(crypto), '[object Crypto]');

		assert.throws(() => crypto.getRandomValues({}), TypeError);
		for (const bad of [
			new DataView(new ArrayBuffer(8)),
			new Float32Array(2),
			new Float64Array(2),
		]) {
			assert.throws(
				() => crypto.getRandomValues(bad),
				(err) => err.name === 'TypeMismatchError',
			);
		}
		assert.throws(
			() => crypto.getRandomValues(new Uint8Array(65537)),
			(err) => err.name === 'QuotaExceededError',
		);

		const backing = new Uint8Array(12);
		const view = backing.subarray(4, 8);
		assert.equal(crypto.getRandomValues(view), view);
		assert.deepEqual([...backing.subarray(0, 4)], [0, 0, 0, 0]);
		assert.deepEqual([...backing.subarray(8, 12)], [0, 0, 0, 0]);

		const uuid = crypto.randomUUID();
		assert.match(
			uuid,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	} finally {
		await cleanup();
	}
});

test('VirtualCryptoKey freezes algorithm and usages and exposes CryptoKey tag', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		const key = await crypto.subtle.generateKey(
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		assert.equal(Object.prototype.toString.call(key), '[object CryptoKey]');
		assert.equal(Object.isFrozen(key.algorithm), true);
		assert.equal(Object.isFrozen(key.usages), true);
		assert.equal(key.algorithm.name, 'AES-GCM');
		assert.equal(key.algorithm.length, 256);
		assert.deepEqual(key.usages, ['encrypt', 'decrypt']);
		assert.equal(key.extractable, true);
		assert.equal(key.type, 'secret');
	} finally {
		await cleanup();
	}
});
