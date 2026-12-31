import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCache() {
	const outDir = join(
		tmpdir(),
		`stomp-cache-keys-ranges-test-${process.pid}-${Date.now()}`,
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

test('server cache: partitionedKey, parseCacheControl, askedRange, and isCacheable', async () => {
	const { mod, cleanup } = await loadCache();
	try {
		const k1 = mod.partitionedKey(
			'https://cdn.example/a.js',
			'https://top.example',
			'https://frame.example',
		);
		const k2 = mod.partitionedKey(
			'https://cdn.example/a.js',
			'https://other.example',
			'https://frame.example',
		);
		assert.equal(k1.startsWith('https://partition.stomp.invalid/'), true);
		assert.notEqual(k1, k2);

		// parseCacheControl quoted commas, escaping, lowercasing, cache hit
		assert.equal(mod.parseCacheControl(null).size, 0);
		assert.equal(mod.parseCacheControl('').size, 0);
		const cc = mod.parseCacheControl(
			'Public, Max-Age=300, no-cache="set-cookie, x-foo"',
		);
		assert.equal(cc.get('public'), '');
		assert.equal(cc.get('max-age'), '300');
		assert.equal(cc.get('no-cache'), 'set-cookie, x-foo');
		assert.equal(
			mod.parseCacheControl(
				'Public, Max-Age=300, no-cache="set-cookie, x-foo"',
			),
			cc,
		);

		// askedRange variants
		assert.equal(mod.askedRange(null, 100), null);
		assert.deepEqual(mod.askedRange('bytes=0-9', 100), {
			from: 0,
			to: 9,
			size: 100,
		});
		assert.deepEqual(mod.askedRange('bytes=50-', 100), {
			from: 50,
			to: 99,
			size: 100,
		});
		assert.deepEqual(mod.askedRange('bytes=-10', 100), {
			from: 90,
			to: 99,
			size: 100,
		});
		assert.deepEqual(mod.askedRange('bytes=90-500', 100), {
			from: 90,
			to: 99,
			size: 100,
		});
		assert.equal(mod.askedRange('bytes=100-110', 100), undefined);
		assert.equal(mod.askedRange('bytes=10-5', 100), undefined);
		assert.equal(mod.askedRange('bytes=0-1, 2-3', 100), undefined);
		assert.equal(mod.askedRange('items=0-5', 100), undefined);

		// isCacheable checks
		assert.equal(
			mod.isCacheable({
				method: 'POST',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'content-length': '10' }),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({
					'content-length': '10',
					'cache-control': 'no-store',
				}),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'content-length': '10', vary: '*' }),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({
					'content-length': '10',
					vary: '*',
					etag: '"v1"',
				}),
			}),
			true,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'content-length': '10' }),
			}),
			true,
		);
	} finally {
		cleanup();
	}
});
