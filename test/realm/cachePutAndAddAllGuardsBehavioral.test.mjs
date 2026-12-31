import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w573-beh-'));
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

test('VirtualCache.put enforces scheme, method, 206, and Vary:* guards and overwrites matching entry', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const caches = new mod.VirtualCacheStorage('https://cache-guards.example');
		const cache = await caches.open('v1');

		await assert.rejects(
			() => cache.put('ftp://cache-guards.example/a', new Response('no')),
			TypeError,
		);
		await assert.rejects(
			() =>
				cache.put(
					new Request('https://cache-guards.example/a', { method: 'POST' }),
					new Response('no'),
				),
			TypeError,
		);
		await assert.rejects(
			() =>
				cache.put(
					'https://cache-guards.example/a',
					new Response('partial', { status: 206 }),
				),
			TypeError,
		);
		await assert.rejects(
			() =>
				cache.put(
					'https://cache-guards.example/a',
					new Response('wildcard', { headers: { Vary: ' * ' } }),
				),
			TypeError,
		);

		// overwrite existing matching entry in place
		await cache.put(
			'https://cache-guards.example/doc?v=1',
			new Response('first'),
		);
		await cache.put(
			'https://cache-guards.example/doc?v=1',
			new Response('second'),
		);
		const all = await cache.matchAll();
		assert.equal(all.length, 1);
		assert.equal(await all[0].text(), 'second');

		// filtered keys()
		await cache.put('https://cache-guards.example/other', new Response('o'));
		const filtered = await cache.keys('https://cache-guards.example/doc?v=9', {
			ignoreSearch: true,
		});
		assert.equal(filtered.length, 1);
		assert.equal(filtered[0].url, 'https://cache-guards.example/doc?v=1');
	} finally {
		await cleanup();
	}
});

test('VirtualCache.add and addAll require fetch and reject non-ok responses', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const noFetch = new mod.VirtualCacheStorage('https://cache-add.example');
		const cNoFetch = await noFetch.open('v1');
		await assert.rejects(() => cNoFetch.add('/a'), TypeError);

		const seen = [];
		const withFetch = new mod.VirtualCacheStorage('https://cache-add.example', {
			fetch: async (req) => {
				seen.push(req.url);
				if (req.url.endsWith('/missing')) {
					return new Response('nope', { status: 404 });
				}
				return new Response(`ok:${req.url}`, { status: 200 });
			},
		});
		const cache = await withFetch.open('v1');

		await cache.add('/one');
		const hit = await cache.match('https://cache-add.example/one');
		assert.equal(await hit.text(), 'ok:https://cache-add.example/one');

		await assert.rejects(() => cache.addAll(['/two', '/missing']), TypeError);
		// non-ok response aborts addAll before storing /two
		assert.equal(await cache.match('https://cache-add.example/two'), undefined);
		assert.deepEqual(seen, [
			'https://cache-add.example/one',
			'https://cache-add.example/two',
			'https://cache-add.example/missing',
		]);
	} finally {
		await cleanup();
	}
});
