import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { MemoryCache } from './src/server/cache.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('MemoryCache Vary matching handles multi-header, empty segments, wildcard *, and non-ASCII whitespace', async () => {
	const { MemoryCache } = await loadCache();
	const cache = new MemoryCache();
	try {
		const key = MemoryCache.key(
			'https://site.example',
			false,
			'https://example.com/resource.js',
		);
		const reqHeaders = new Headers({
			'accept-encoding': 'br',
			'accept-language': 'en-US',
			origin: 'https://app.example.com',
		});
		const res = new Response('body-1', {
			status: 200,
			headers: {
				'cache-control': 'public, max-age=300',
				vary: ' Accept-Encoding , , \u00a0Accept-Language\u00a0, Origin ',
			},
		});
		cache.keep(key, reqHeaders, res, new Blob(['body-1']));

		const hit = cache.match(key, reqHeaders);
		assert.ok(hit, 'matching Vary headers should hit memory cache');
		assert.equal(await hit.text(), 'body-1');

		const missHeaders = new Headers({
			'accept-encoding': 'gzip',
			'accept-language': 'en-US',
			origin: 'https://app.example.com',
		});
		assert.equal(
			cache.match(key, missHeaders),
			null,
			'differing Vary header should miss memory cache',
		);

		const starKey = MemoryCache.key(
			'https://site.example',
			false,
			'https://example.com/star.js',
		);
		const starHeaders = new Headers({ 'accept-encoding': 'br' });
		const starRes = new Response('star', {
			status: 200,
			headers: {
				'cache-control': 'public, max-age=300',
				vary: 'Accept-Encoding, *',
			},
		});
		cache.keep(starKey, starHeaders, starRes, new Blob(['star']));
		assert.equal(
			cache.match(starKey, starHeaders),
			null,
			'Vary containing * must not be served from cache',
		);
	} finally {
		cache.clear();
	}
});
