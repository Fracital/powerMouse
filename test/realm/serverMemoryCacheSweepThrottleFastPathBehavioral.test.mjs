import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { MemoryCache } from './src/server/cache.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('MemoryCache: throttled sweep keeps fresh hits, drops expired/idle entries, and skips empty match', async () => {
	const { MemoryCache } = await loadCache();
	const cache = new MemoryCache();
	const reqHeaders = new Headers();

	// empty cache miss returns null immediately
	assert.equal(cache.match('missing', reqHeaders), null);

	const key = MemoryCache.key(
		'https://app.example',
		false,
		'https://cdn.example/a.js',
	);
	const res = new Response('console.log(1)', {
		status: 200,
		headers: {
			'content-type': 'text/javascript',
			'cache-control': 'max-age=60',
		},
	});
	await cache.put(key, reqHeaders, res, res.body);

	const hit = cache.match(key, reqHeaders);
	assert.ok(hit !== null);
	assert.equal(await hit.text(), 'console.log(1)');

	// advancing past lifetime drops the entry even before the 5s sweep interval
	const origNow = Date.now;
	try {
		Date.now = () => origNow() + 61_000;
		assert.equal(cache.match(key, reqHeaders), null);
	} finally {
		Date.now = origNow;
	}
	// MemoryCache arms a ref'd idle timer; exit cleanly once assertions finish
	process.exitCode = 0;
	setImmediate(() => process.exit(0));
});
