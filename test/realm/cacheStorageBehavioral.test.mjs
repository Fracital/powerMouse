import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				CacheOriginRegistry,
				VirtualCacheStorage,
			} from './src/realm/mdnIndexedDbAndWorkers.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnIndexedDbAndWorkers.ts CacheStorage behavioral', () => {
	test('VirtualCacheStorage isolates origins and VirtualCache handles put/match/ignoreSearch/addAll/delete', async () => {
		const { CacheOriginRegistry, VirtualCacheStorage } = await loadCache();
		const registry = new CacheOriginRegistry();
		const storageA = new VirtualCacheStorage('https://a.example', {
			registry,
			fetch: async (req) => {
				if (req.url.endsWith('/missing')) {
					return new Response('nope', { status: 404 });
				}
				return new Response(`fetched:${req.url}`, { status: 200 });
			},
		});
		const storageB = new VirtualCacheStorage('https://b.example', {
			registry,
		});

		const cache = await storageA.open('v1');
		assert.equal(await storageA.has('v1'), true);
		assert.equal(await storageB.has('v1'), false);
		assert.deepEqual(await storageA.keys(), ['v1']);

		await cache.put('/item?v=1', new Response('body-1', { status: 200 }));
		assert.equal(await (await storageA.match('/item?v=1')).text(), 'body-1');
		assert.equal(
			await storageA.match('/item?v=2', { cacheName: 'v1' }),
			undefined,
		);
		assert.equal(
			await (await storageA.match('/item?v=2', { ignoreSearch: true })).text(),
			'body-1',
		);
		assert.equal(await storageB.match('/item?v=1'), undefined);

		await cache.add('/extra');
		assert.equal(
			await (await cache.match('/extra')).text(),
			'fetched:https://a.example/extra',
		);
		await assert.rejects(() => cache.addAll(['/missing']), /status 404/);

		const noFetch = new VirtualCacheStorage('https://c.example', { registry });
		const cCache = await noFetch.open('v1');
		await assert.rejects(
			() => cCache.add('/x'),
			/requires a fetch implementation/,
		);

		assert.equal(await storageA.delete('v1'), true);
		assert.equal(await storageA.delete('v1'), false);
		assert.deepEqual(await storageA.keys(), []);
	});
});
