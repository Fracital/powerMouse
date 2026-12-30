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
		`stomp-cache-test-${process.pid}-${Date.now()}`,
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

test('server cache: partitionedKey, parseCacheControl, alwaysRevalidated, hasValidator, freshnessLifetime, credentialsKey', async () => {
	const { mod, cleanup } = await loadCacheModule();
	try {
		assert.equal(
			mod.partitionedKey(
				'https://cdn.example/a.js',
				'https://top.example',
				'https://frame.example',
			),
			'https://partition.stomp.invalid/https%3A%2F%2Ftop.example/https%3A%2F%2Fframe.example/https%3A%2F%2Fcdn.example%2Fa.js',
		);

		assert.equal(mod.parseCacheControl(null).size, 0);
		assert.equal(mod.parseCacheControl('').size, 0);
		const cc = mod.parseCacheControl(
			'public, max-age=3600, no-cache="set-cookie, x-foo", stale-while-revalidate="60"',
		);
		assert.equal(cc.get('public'), '');
		assert.equal(cc.get('max-age'), '3600');
		assert.equal(cc.get('no-cache'), 'set-cookie, x-foo');
		assert.equal(cc.get('stale-while-revalidate'), '60');

		assert.equal(
			mod.alwaysRevalidated(
				new Headers({ 'cache-control': 'no-cache="set-cookie"' }),
			),
			false,
		);
		assert.equal(
			mod.alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
			true,
		);
		assert.equal(
			mod.alwaysRevalidated(new Headers({ pragma: 'no-cache' })),
			true,
		);

		assert.equal(mod.hasValidator(200, new Headers({ etag: '"v1"' })), true);
		assert.equal(
			mod.hasValidator(
				200,
				new Headers({ 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }),
			),
			true,
		);
		assert.equal(mod.hasValidator(404, new Headers({ etag: '"v1"' })), false);
		assert.equal(mod.hasValidator(200, new Headers()), false);

		assert.equal(
			mod.freshnessLifetime(
				new Headers({ 'cache-control': 'max-age=120, s-maxage=999' }),
				200,
			),
			120,
		);
		const baseDate = Date.parse('2025-01-01T00:00:00Z');
		assert.equal(
			mod.freshnessLifetime(
				new Headers({
					date: '2025-01-01T00:00:00Z',
					expires: '2025-01-01T00:01:00Z',
				}),
				200,
				baseDate,
			),
			60,
		);
		assert.equal(
			mod.freshnessLifetime(
				new Headers({
					date: '2025-01-01T00:00:00Z',
					expires: 'not-a-date',
				}),
				200,
				baseDate,
			),
			0,
		);
		// heuristic: 10% of age from Last-Modified
		assert.equal(
			mod.freshnessLifetime(
				new Headers({
					date: '2025-01-01T00:01:40Z',
					'last-modified': '2025-01-01T00:00:00Z',
				}),
				200,
			),
			10,
		);
		assert.equal(mod.freshnessLifetime(new Headers(), 301), Infinity);
		assert.equal(mod.freshnessLifetime(new Headers(), 200), null);

		assert.equal(mod.credentialsKey(new Headers()), '');
		const k1 = mod.credentialsKey(new Headers({ cookie: 'a=1' }));
		const k2 = mod.credentialsKey(new Headers({ cookie: 'a=2' }));
		assert.ok(k1.length > 0);
		assert.notEqual(k1, k2);
	} finally {
		cleanup();
	}
});

test('server cache: mayKeep, isCacheable, contentRange, askedRange, isPartCacheable, sameVersion, varyKey, splitForStores', async () => {
	const { mod, cleanup } = await loadCacheModule();
	try {
		assert.equal(
			mod.mayKeep({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
			}),
			true,
		);
		assert.equal(
			mod.mayKeep({
				method: 'POST',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers(),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				method: 'GET',
				requestHeaders: new Headers({ authorization: 'Bearer x' }),
				status: 200,
				responseHeaders: new Headers(),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep({
				method: 'GET',
				requestHeaders: new Headers({ cookie: 'sid=1' }),
				status: 200,
				responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep(
				{
					method: 'GET',
					requestHeaders: new Headers({ cookie: 'sid=1' }),
					status: 200,
					responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
				},
				true,
			),
			true,
		);
		assert.equal(
			mod.mayKeep(
				{
					method: 'GET',
					requestHeaders: new Headers({ cookie: 'sid=1' }),
					status: 200,
					responseHeaders: new Headers({
						'cache-control': 'max-age=60',
						vary: 'Cookie',
					}),
				},
				true,
			),
			false,
		);

		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'content-length': '128' }),
			}),
			true,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 206,
				responseHeaders: new Headers(),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ 'cache-control': 'no-store' }),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ vary: '*' }),
			}),
			false,
		);
		assert.equal(
			mod.isCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 200,
				responseHeaders: new Headers({ vary: '*', etag: '"abc"' }),
			}),
			true,
		);

		assert.deepEqual(mod.contentRange('bytes 0-9/100'), {
			from: 0,
			to: 9,
			size: 100,
		});
		assert.equal(mod.contentRange('bytes 10-5/100'), null);
		assert.equal(mod.contentRange('bytes 0-100/100'), null);

		assert.deepEqual(mod.askedRange('bytes=5-20', 10), {
			from: 5,
			to: 9,
			size: 10,
		});
		assert.deepEqual(mod.askedRange('bytes=-4', 10), {
			from: 6,
			to: 9,
			size: 10,
		});
		assert.equal(mod.askedRange('bytes=-0', 10), undefined);
		assert.equal(mod.askedRange(null, 10), null);
		assert.equal(mod.askedRange('bytes=0-1, 2-3', 10), undefined);

		assert.equal(
			mod.isPartCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 206,
				responseHeaders: new Headers({
					'content-range': 'bytes 0-3/10',
					etag: '"strong"',
				}),
			}),
			true,
		);
		assert.equal(
			mod.isPartCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 206,
				responseHeaders: new Headers({
					'content-range': 'bytes 0-3/10',
					etag: 'W/"weak"',
				}),
			}),
			false,
		);

		assert.equal(
			mod.sameVersion(
				new Headers({ etag: '"a"' }),
				new Headers({ etag: '"a"' }),
			),
			true,
		);
		assert.equal(
			mod.sameVersion(
				new Headers({ etag: '"a"' }),
				new Headers({ etag: '"b"' }),
			),
			false,
		);

		assert.equal(mod.HttpCache.varyKey(null, new Headers()), '[]');
		assert.equal(
			mod.HttpCache.varyKey(
				'User-Agent, Accept-Encoding',
				new Headers({ 'accept-encoding': 'br', 'user-agent': 'UA' }),
			),
			JSON.stringify([
				['accept-encoding', 'br'],
				['user-agent', 'UA'],
			]),
		);
		assert.ok(mod.HttpCache.varyKey('*', new Headers()).startsWith('* '));

		// splitForStores delivers chunks to store and page streams
		const payload = new Uint8Array([1, 2, 3, 4]);
		const source = new ReadableStream({
			start(controller) {
				controller.enqueue(payload);
				controller.close();
			},
		});
		const [[storeStream], pageStream] = mod.splitForStores(
			source,
			new Headers({ 'content-length': '4' }),
			1,
		);
		const [storeBytes, pageBytes] = await Promise.all([
			new Response(storeStream).bytes(),
			new Response(pageStream).bytes(),
		]);
		assert.deepEqual(storeBytes, payload);
		assert.deepEqual(pageBytes, payload);
	} finally {
		cleanup();
	}
});
