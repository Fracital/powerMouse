import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w498-beh-'));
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

test('VirtualCrypto enforces getRandomValues guards, respects subarray bounds, and generates UUIDs', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const crypto = new mod.VirtualCrypto();
		assert.equal(Object.prototype.toString.call(crypto), '[object Crypto]');
		assert.ok(crypto.subtle instanceof mod.VirtualSubtleCrypto);

		assert.throws(() => crypto.getRandomValues({}), TypeError);
		for (const bad of [
			new DataView(new ArrayBuffer(4)),
			new Float32Array(2),
			new Float64Array(1),
		]) {
			assert.throws(
				() => crypto.getRandomValues(bad),
				(err) => err && err.name === 'TypeMismatchError',
			);
		}
		assert.throws(
			() => crypto.getRandomValues(new Uint8Array(65537)),
			(err) => err && err.name === 'QuotaExceededError',
		);

		const backing = new Uint8Array(12);
		backing.fill(0xaa);
		const view = backing.subarray(4, 8);
		const ret = crypto.getRandomValues(view);
		assert.equal(ret, view);
		assert.deepEqual(
			Array.from(backing.subarray(0, 4)),
			[0xaa, 0xaa, 0xaa, 0xaa],
		);
		assert.deepEqual(
			Array.from(backing.subarray(8, 12)),
			[0xaa, 0xaa, 0xaa, 0xaa],
		);

		const u1 = crypto.randomUUID();
		const u2 = crypto.randomUUID();
		assert.match(
			u1,
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		assert.notEqual(u1, u2);
	} finally {
		await cleanup();
	}
});
