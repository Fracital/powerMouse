import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadCache() {
	const result = await build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('MemoryCache ignores negative and non-finite Age headers', async () => {
	const { MemoryCache } = await loadCache();
	const cache = new MemoryCache();
	const reqHeaders = new Headers();
	const body = new Blob([new Uint8Array([1, 2, 3])]);

	try {
		// Negative Age must not extend a max-age=0 response into staying fresh.
		const negRes = new Response(null, {
			status: 200,
			statusText: 'OK',
			headers: { 'cache-control': 'max-age=0', age: '-99999' },
		});
		cache.keep('https://example.com/neg', reqHeaders, negRes, body);
		assert.equal(cache.match('https://example.com/neg', reqHeaders), null);

		// -Infinity Age must also not keep a max-age=0 response alive.
		const infRes = new Response(null, {
			status: 200,
			statusText: 'OK',
			headers: { 'cache-control': 'max-age=0', age: '-Infinity' },
		});
		cache.keep('https://example.com/inf', reqHeaders, infRes, body);
		assert.equal(cache.match('https://example.com/inf', reqHeaders), null);

		// Positive Age still shortens lifetime normally (max-age=10, age=20 -> expired).
		const agedRes = new Response(null, {
			status: 200,
			statusText: 'OK',
			headers: { 'cache-control': 'max-age=10', age: '20' },
		});
		cache.keep('https://example.com/aged', reqHeaders, agedRes, body);
		assert.equal(cache.match('https://example.com/aged', reqHeaders), null);

		// Fresh positive entry is still served.
		const freshRes = new Response(null, {
			status: 200,
			statusText: 'OK',
			headers: { 'cache-control': 'max-age=60', age: '5' },
		});
		cache.keep('https://example.com/fresh', reqHeaders, freshRes, body);
		assert.ok(cache.match('https://example.com/fresh', reqHeaders));
	} finally {
		cache.clear();
	}
});
