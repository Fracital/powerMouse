import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w504-beh-'));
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

test('VirtualSubtleCrypto runs PBKDF2 deriveKey and HKDF deriveBits deterministically', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const subtle = new mod.VirtualCrypto().subtle;

		const pwKey = await subtle.importKey(
			'raw',
			new TextEncoder().encode('hunter2'),
			'PBKDF2',
			false,
			['deriveBits', 'deriveKey'],
		);
		const salt = new Uint8Array(16).fill(7);
		const aesKey = await subtle.deriveKey(
			{ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' },
			pwKey,
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const rawAes = new Uint8Array(await subtle.exportKey('raw', aesKey));
		const bits = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'PBKDF2', salt, iterations: 1000, hash: 'SHA-256' },
				pwKey,
				256,
			),
		);
		assert.deepEqual(rawAes, bits);

		const ikm = await subtle.importKey(
			'raw',
			new TextEncoder().encode('ikm-material'),
			'HKDF',
			false,
			['deriveBits'],
		);
		const info = new TextEncoder().encode('ctx-info');
		const hk1 = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'HKDF', hash: 'SHA-256', salt, info },
				ikm,
				256,
			),
		);
		const hk2 = new Uint8Array(
			await subtle.deriveBits(
				{ name: 'HKDF', hash: 'SHA-256', salt, info },
				ikm,
				256,
			),
		);
		assert.equal(hk1.byteLength, 32);
		assert.deepEqual(hk1, hk2);
	} finally {
		await cleanup();
	}
});
