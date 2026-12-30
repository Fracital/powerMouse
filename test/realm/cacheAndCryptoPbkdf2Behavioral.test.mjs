import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w333-beh-'));
	const idbOut = path.join(dir, 'idb.mjs');
	const scOut = path.join(dir, 'sc.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
	]);
	const [idb, sc] = await Promise.all([
		import(pathToFileURL(idbOut).href),
		import(pathToFileURL(scOut).href),
	]);
	return {
		idb,
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCacheStorage/VirtualCache put/match/delete, ignoreSearch, Vary:*, and origin isolation', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const registry = new idb.CacheOriginRegistry();
		const cachesA = new idb.VirtualCacheStorage('https://a.example', {
			registry,
		});
		const cachesB = new idb.VirtualCacheStorage('https://b.example', {
			registry,
		});

		const cacheA = await cachesA.open('v1');
		const url = 'https://a.example/data?v=1';
		await cacheA.put(url, new Response('payload-1', { status: 200 }));

		// Same origin matches exact and with ignoreSearch
		const exact = await cacheA.match(url);
		assert.equal(await exact.text(), 'payload-1');
		const ignored = await cacheA.match('https://a.example/data?v=2', {
			ignoreSearch: true,
		});
		assert.equal(await ignored.text(), 'payload-1');
		assert.equal(await cacheA.match('https://a.example/data?v=2'), undefined);

		// Different origin is isolated
		const cacheB = await cachesB.open('v1');
		assert.equal(await cacheB.match(url), undefined);

		// Reject 206 Partial Content and Vary: *
		await assert.rejects(
			() =>
				cacheA.put(
					'https://a.example/part',
					new Response('p', { status: 206 }),
				),
			TypeError,
		);
		await assert.rejects(
			() =>
				cacheA.put(
					'https://a.example/star',
					new Response('s', { status: 200, headers: { Vary: '*' } }),
				),
			TypeError,
		);

		assert.equal(await cacheA.delete(url), true);
		assert.equal(await cacheA.delete(url), false);
		assert.equal(await cachesA.has('v1'), true);
		assert.equal(await cachesA.delete('v1'), true);
		assert.equal(await cachesA.has('v1'), false);
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto PBKDF2 deriveKey/deriveBits and WritableStream.abort', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const subtle = new sc.VirtualSubtleCrypto();
		const passBytes = new TextEncoder().encode('correct-horse-battery');
		const baseKey = await subtle.importKey('raw', passBytes, 'PBKDF2', false, [
			'deriveBits',
			'deriveKey',
		]);
		const salt = new Uint8Array(16);
		salt[0] = 0x5a;
		const params = {
			name: 'PBKDF2',
			salt,
			iterations: 1000,
			hash: 'SHA-256',
		};
		const bits = await subtle.deriveBits(params, baseKey, 256);
		assert.equal(bits.byteLength, 32);

		const derivedKey = await subtle.deriveKey(
			params,
			baseKey,
			{ name: 'AES-GCM', length: 256 },
			true,
			['encrypt', 'decrypt'],
		);
		const rawKey = new Uint8Array(await subtle.exportKey('raw', derivedKey));
		assert.deepEqual(rawKey, new Uint8Array(bits));

		// VirtualTransformStream error propagates to readable and writable
		const ts = new sc.VirtualTransformStream({
			transform() {
				throw new Error('transform-boom');
			},
		});
		const writer = ts.writable.getWriter();
		const reader = ts.readable.getReader();
		await assert.rejects(() => writer.write('x'), /transform-boom/);
		await assert.rejects(() => reader.read(), /transform-boom/);

		// VirtualWritableStream abort invokes underlying sink abort callback
		let abortedReason = null;
		const ws = new sc.VirtualWritableStream({
			abort(reason) {
				abortedReason = reason;
			},
		});
		await ws.abort('user-stop');
		assert.equal(abortedReason, 'user-stop');
	} finally {
		await cleanup();
	}
});
