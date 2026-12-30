import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let wave3;
let idb;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-ce-cache-single-read-'));
	await Promise.all([
		esbuild.build({
			entryPoints: [resolve('src/realm/mdnWave3Platform.ts')],
			outfile: join(tempDir, 'mdnWave3Platform.mjs'),
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			target: 'es2022',
		}),
		esbuild.build({
			entryPoints: [resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
			outfile: join(tempDir, 'mdnIndexedDbAndWorkers.mjs'),
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			target: 'es2022',
		}),
	]);
	wave3 = await import(
		pathToFileURL(join(tempDir, 'mdnWave3Platform.mjs')).href
	);
	idb = await import(
		pathToFileURL(join(tempDir, 'mdnIndexedDbAndWorkers.mjs')).href
	);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualCustomElementRegistry.define reads observedAttributes once', () => {
	const registry = new wave3.VirtualCustomElementRegistry();
	let reads = 0;
	class MyEl {
		static get observedAttributes() {
			reads++;
			return reads === 1 ? ['data-a'] : ['data-b'];
		}
	}
	registry.define('my-single-read-el', MyEl);
	assert.equal(reads, 1);
});

test('VirtualCache.matchAll reads query options once across multiple entries', async () => {
	const storage = new idb.VirtualCacheStorage('https://example.test');
	const cache = await storage.open('v1');
	await cache.put('https://example.test/a', new Response('1'));
	await cache.put('https://example.test/b', new Response('2'));
	await cache.put('https://example.test/c', new Response('3'));

	let ignoreMethodReads = 0;
	let ignoreSearchReads = 0;
	let ignoreVaryReads = 0;
	const opts = {
		get ignoreMethod() {
			ignoreMethodReads++;
			return false;
		},
		get ignoreSearch() {
			ignoreSearchReads++;
			return false;
		},
		get ignoreVary() {
			ignoreVaryReads++;
			return false;
		},
	};
	const matches = await cache.matchAll('https://example.test/b', opts);
	assert.equal(matches.length, 1);
	assert.equal(ignoreMethodReads, 1);
	assert.equal(ignoreSearchReads, 1);
	assert.equal(ignoreVaryReads, 1);
});

test('VirtualCache.keys, delete, and VirtualCacheStorage.match read query options once', async () => {
	const storage = new idb.VirtualCacheStorage('https://example.test');
	const c1 = await storage.open('c1');
	const c2 = await storage.open('c2');
	await c1.put('https://example.test/x', new Response('1'));
	await c1.put('https://example.test/y', new Response('2'));
	await c2.put('https://example.test/z', new Response('3'));

	const makeCounterOpts = (cacheName) => {
		const counts = {
			cacheName: 0,
			ignoreMethod: 0,
			ignoreSearch: 0,
			ignoreVary: 0,
		};
		return {
			counts,
			opts: {
				get cacheName() {
					counts.cacheName++;
					return cacheName;
				},
				get ignoreMethod() {
					counts.ignoreMethod++;
					return false;
				},
				get ignoreSearch() {
					counts.ignoreSearch++;
					return false;
				},
				get ignoreVary() {
					counts.ignoreVary++;
					return false;
				},
			},
		};
	};

	const k = makeCounterOpts(undefined);
	assert.equal((await c1.keys('https://example.test/x', k.opts)).length, 1);
	assert.deepEqual(k.counts, {
		cacheName: 0,
		ignoreMethod: 1,
		ignoreSearch: 1,
		ignoreVary: 1,
	});

	const s = makeCounterOpts('c1');
	assert.ok(await storage.match('https://example.test/y', s.opts));
	assert.deepEqual(s.counts, {
		cacheName: 1,
		ignoreMethod: 1,
		ignoreSearch: 1,
		ignoreVary: 1,
	});

	const d = makeCounterOpts(undefined);
	assert.equal(await c1.delete('https://example.test/x', d.opts), true);
	assert.deepEqual(d.counts, {
		cacheName: 0,
		ignoreMethod: 1,
		ignoreSearch: 1,
		ignoreVary: 1,
	});
});
