import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w563-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('VirtualCacheStorage isolates origins via CacheOriginRegistry and scopes match/delete/keys', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const registry = new mod.CacheOriginRegistry();
		const sA1 = new mod.VirtualCacheStorage('https://a.example', { registry });
		const sA2 = new mod.VirtualCacheStorage('https://a.example/', { registry });
		const sB = new mod.VirtualCacheStorage('https://b.example', { registry });

		const c1 = await sA1.open('v1');
		await c1.put('https://a.example/item', new Response('from-v1'));
		const c2 = await sA1.open('v2');
		await c2.put('https://a.example/item', new Response('from-v2'));

		// Same normalized origin shares caches.
		assert.equal(await sA2.has('v1'), true);
		assert.deepEqual(await sA2.keys(), ['v1', 'v2']);
		assert.equal(
			await (
				await sA2.match('https://a.example/item', { cacheName: 'v2' })
			).text(),
			'from-v2',
		);
		assert.equal(
			await sA2.match('https://a.example/item', { cacheName: 'missing' }),
			undefined,
		);
		assert.equal(
			await (await sA2.match('https://a.example/item')).text(),
			'from-v1',
		);

		// Different origin is isolated.
		assert.equal(await sB.has('v1'), false);
		assert.deepEqual(await sB.keys(), []);
		assert.equal(await sB.match('https://a.example/item'), undefined);

		// delete() returns true when removed, false when absent.
		assert.equal(await sA1.delete('v1'), true);
		assert.equal(await sA1.delete('v1'), false);
		assert.deepEqual(await sA2.keys(), ['v2']);

		// clearOrigin clears only origin A.
		const cb = await sB.open('keep');
		await cb.put('https://b.example/ok', new Response('ok'));
		registry.clearOrigin('https://a.example');
		assert.deepEqual(await sA1.keys(), []);
		assert.deepEqual(await sB.keys(), ['keep']);
	} finally {
		await cleanup();
	}
});
