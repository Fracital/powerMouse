import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadIdb() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w351-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const idb = await import(pathToFileURL(out).href);
	return {
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCache match, ignoreSearch, ignoreMethod, Vary/ignoreVary, keys, and delete', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const caches = new idb.VirtualCacheStorage('https://cache.example');
		const cache = await caches.open('v1');

		await cache.put(
			'https://cache.example/item?a=1',
			new Response('body-1', {
				headers: { Vary: 'Accept-Language' },
			}),
		);
		await cache.put(
			new Request('https://cache.example/item?a=1', {
				headers: { 'Accept-Language': 'fr' },
			}),
			new Response('body-fr', {
				headers: { Vary: 'Accept-Language' },
			}),
		);

		// cloned body survives multiple reads
		const m1 = await cache.match('https://cache.example/item?a=1');
		const m2 = await cache.match('https://cache.example/item?a=1');
		assert.equal(await m1.text(), 'body-1');
		assert.equal(await m2.text(), 'body-1');

		// ignoreSearch
		assert.equal(
			await cache.match('https://cache.example/item?a=999'),
			undefined,
		);
		const ignoredSearch = await cache.match(
			'https://cache.example/item?a=999',
			{ ignoreSearch: true },
		);
		assert.equal(await ignoredSearch.text(), 'body-1');

		// ignoreMethod
		const postReq = new Request('https://cache.example/item?a=1', {
			method: 'POST',
		});
		assert.equal(await cache.match(postReq), undefined);
		const ignoredMethod = await cache.match(postReq, { ignoreMethod: true });
		assert.equal(await ignoredMethod.text(), 'body-1');

		// Vary matching vs ignoreVary
		const allExact = await cache.matchAll(
			new Request('https://cache.example/item?a=1', {
				headers: { 'Accept-Language': 'fr' },
			}),
		);
		assert.equal(allExact.length, 1);
		assert.equal(await allExact[0].text(), 'body-fr');

		const allIgnoredVary = await cache.matchAll(
			new Request('https://cache.example/item?a=1', {
				headers: { 'Accept-Language': 'de' },
			}),
			{ ignoreVary: true },
		);
		assert.equal(allIgnoredVary.length, 2);

		// keys and delete
		assert.equal((await cache.keys()).length, 2);
		const deleted = await cache.delete('https://cache.example/item?a=1', {
			ignoreVary: true,
		});
		assert.equal(deleted, true);
		assert.equal((await cache.keys()).length, 0);
		assert.equal(await cache.delete('https://cache.example/item?a=1'), false);
	} finally {
		await cleanup();
	}
});

test('VirtualCacheStorage multi-cache match, delete, and origin isolation', async () => {
	const { idb, cleanup } = await loadIdb();
	try {
		const reg = new idb.CacheOriginRegistry();
		const sA = new idb.VirtualCacheStorage('https://a.example', reg);
		const sB = new idb.VirtualCacheStorage('https://b.example', reg);

		const a1 = await sA.open('c1');
		const a2 = await sA.open('c2');
		await a1.put('https://a.example/x', new Response('from-c1'));
		await a2.put('https://a.example/x', new Response('from-c2'));

		assert.deepEqual(await sA.keys(), ['c1', 'c2']);
		assert.equal(await sA.has('c1'), true);
		assert.equal(await sB.has('c1'), false);

		const globalHit = await sA.match('https://a.example/x');
		assert.equal(await globalHit.text(), 'from-c1');

		const namedHit = await sA.match('https://a.example/x', {
			cacheName: 'c2',
		});
		assert.equal(await namedHit.text(), 'from-c2');

		assert.equal(await sA.delete('c1'), true);
		assert.equal(await sA.delete('c1'), false);
		assert.deepEqual(await sA.keys(), ['c2']);
	} finally {
		await cleanup();
	}
});
