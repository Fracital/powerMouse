import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadMemoryCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { MemoryCache } from './src/server/cache.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	const mod = await import(url);
	return mod.MemoryCache;
}

test('MemoryCache.keeps, key, and origin classify cacheable responses accurately', async () => {
	const MemoryCache = await loadMemoryCache();

	const key = MemoryCache.key(
		'https://site.test',
		true,
		'https://cdn.test/a.js',
	);
	assert.equal(key, 'https://site.test c https://cdn.test/a.js');
	assert.equal(MemoryCache.origin(key), 'https://cdn.test');
	assert.equal(MemoryCache.origin('not-a-url'), null);

	assert.equal(
		MemoryCache.keeps(200, new Headers({ 'cache-control': 'max-age=60' })),
		true,
	);
	assert.equal(
		MemoryCache.keeps(304, new Headers({ 'cache-control': 'max-age=60' })),
		false,
	);
	assert.equal(
		MemoryCache.keeps(
			200,
			new Headers({ 'cache-control': 'no-store, max-age=60' }),
		),
		false,
	);
	assert.equal(
		MemoryCache.keeps(
			200,
			new Headers({ 'cache-control': 'no-cache, max-age=60' }),
		),
		false,
	);
	assert.equal(
		MemoryCache.keeps(
			200,
			new Headers({ 'cache-control': 'max-age=60', vary: '*' }),
		),
		false,
	);
	assert.equal(
		MemoryCache.keeps(200, new Headers({ 'cache-control': 'max-age=0' })),
		false,
	);
});

test('MemoryCache.match uses FIFO eviction, strips set-cookie, checks Vary, and supports clearOrigin', async () => {
	const MemoryCache = await loadMemoryCache();
	const mc = new MemoryCache();
	// 1/64 of 96 MiB = 1.5 MiB budget.
	mc.share(64);

	try {
		const k1 = MemoryCache.key('https://site.test', false, 'https://a.test/1');
		const k2 = MemoryCache.key('https://site.test', false, 'https://a.test/2');
		const k3 = MemoryCache.key('https://site.test', false, 'https://b.test/3');
		const chunk = 'x'.repeat(600 * 1024);

		mc.keep(
			k1,
			new Headers({ 'accept-encoding': 'br' }),
			new Response(chunk, {
				status: 200,
				headers: {
					'cache-control': 'max-age=60',
					'set-cookie': 'secret=1',
					vary: 'accept-encoding',
				},
			}),
			new Blob([chunk]),
		);
		mc.keep(
			k2,
			new Headers(),
			new Response(chunk, {
				status: 200,
				headers: { 'cache-control': 'max-age=60' },
			}),
			new Blob([chunk]),
		);

		// Vary mismatch misses; matching header hits and drops set-cookie.
		assert.equal(
			mc.match(k1, new Headers({ 'accept-encoding': 'gzip' })),
			null,
		);
		const hit1 = mc.match(k1, new Headers({ 'accept-encoding': 'br' }));
		assert.ok(hit1);
		assert.equal(hit1.headers.has('set-cookie'), false);
		assert.equal((await hit1.text()).length, chunk.length);

		// Adding k3 (3 * 400 KiB > 1 MiB) evicts k1 first (FIFO, despite hit1).
		mc.keep(
			k3,
			new Headers(),
			new Response(chunk, {
				status: 200,
				headers: { 'cache-control': 'max-age=60' },
			}),
			new Blob([chunk]),
		);
		assert.equal(mc.match(k1, new Headers({ 'accept-encoding': 'br' })), null);
		assert.ok(mc.match(k2, new Headers()));
		assert.ok(mc.match(k3, new Headers()));

		mc.clearOrigin('https://a.test');
		assert.equal(mc.match(k2, new Headers()), null);
		assert.ok(mc.match(k3, new Headers()));
	} finally {
		mc.clear();
	}
});
