import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCacheModule() {
	const outDir = join(
		tmpdir(),
		`stomp-cache-mem-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cache.mjs');
	await esbuild.build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server cache: byteRange, clearsCache, MEMORY_DESTINATIONS, and MemoryCache', async () => {
	const { mod, cleanup } = await loadCacheModule();
	const mc = new mod.MemoryCache();
	try {
		assert.equal(mod.MEMORY_DESTINATIONS.has('script'), true);
		assert.equal(mod.MEMORY_DESTINATIONS.has('document'), false);

		assert.equal(mod.clearsCache(null), false);
		assert.equal(mod.clearsCache('cache'), false);
		assert.equal(mod.clearsCache('"cookies"'), false);
		assert.equal(mod.clearsCache('"cookies", "cache"'), true);
		assert.equal(mod.clearsCache(' "*" '), true);

		assert.equal(await mod.byteRange(new Response('0123456789'), null), null);
		assert.equal(
			await mod.byteRange(new Response('nope', { status: 404 }), 'bytes=0-1'),
			null,
		);
		const partial = await mod.byteRange(
			new Response('0123456789', { status: 200 }),
			'bytes=2-5',
		);
		assert.ok(partial);
		assert.equal(partial.status, 206);
		assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
		assert.equal(partial.headers.get('content-length'), '4');
		assert.equal(await partial.text(), '2345');

		const suffix = await mod.byteRange(
			new Response('0123456789', { status: 200 }),
			'bytes=-3',
		);
		assert.equal(await suffix.text(), '789');
		assert.equal(
			await mod.byteRange(new Response('0123456789'), 'bytes=50-60'),
			null,
		);

		const k1 = mod.MemoryCache.key(
			'https://top.example',
			true,
			'https://cdn.example/a.js',
		);
		const k2 = mod.MemoryCache.key(
			'https://top.example',
			false,
			'https://other.example/b.js',
		);
		assert.equal(mod.MemoryCache.origin(k1), 'https://cdn.example');
		assert.equal(mod.MemoryCache.origin(k2), 'https://other.example');
		assert.equal(mod.MemoryCache.origin('site c not-a-url'), null);
		assert.equal(mc.match(k1, new Headers()), null);
		mc.share(2);
		mc.clearOrigin('https://cdn.example');
		mc.clear();
	} finally {
		mc.clear();
		cleanup();
	}
});
