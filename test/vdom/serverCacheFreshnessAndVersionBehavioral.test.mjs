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
		`stomp-cache-fresh-ver-test-${process.pid}-${Date.now()}`,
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

test('server cache: freshnessLifetime, sameVersion, mayKeep, isPartCacheable, and contentRange', async () => {
	const { mod, cleanup } = await loadCache();
	try {
		// freshnessLifetime precedence: max-age, Expires, heuristic 10% Last-Modified, permanent status, null
		assert.equal(
			mod.freshnessLifetime(
				new Headers({ 'cache-control': 'max-age=120, s-maxage=999' }),
			),
			120,
		);
		const now = Date.parse('2026-01-01T00:00:00Z');
		assert.equal(
			mod.freshnessLifetime(
				new Headers({
					date: '2026-01-01T00:00:00Z',
					expires: '2026-01-01T00:01:00Z',
				}),
				200,
				now,
			),
			60,
		);
		assert.equal(
			mod.freshnessLifetime(new Headers({ expires: 'invalid' }), 200, now),
			0,
		);
		assert.equal(
			mod.freshnessLifetime(
				new Headers({
					date: '2026-01-01T00:00:00Z',
					'last-modified': '2025-12-31T23:59:00Z',
				}),
				200,
				now,
			),
			6,
		);
		assert.equal(mod.freshnessLifetime(new Headers(), 301, now), Infinity);
		assert.equal(mod.freshnessLifetime(new Headers(), 200, now), null);

		// sameVersion
		assert.equal(
			mod.sameVersion(
				new Headers({ etag: '"1"' }),
				new Headers({ etag: '"1"' }),
			),
			true,
		);
		assert.equal(
			mod.sameVersion(
				new Headers({ etag: '"1"' }),
				new Headers({ etag: '"2"' }),
			),
			false,
		);
		assert.equal(
			mod.sameVersion(
				new Headers({ 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' }),
				new Headers({ 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' }),
			),
			true,
		);
		assert.equal(mod.sameVersion(new Headers(), new Headers()), false);

		// mayKeep with cookies and allowCookies
		assert.equal(
			mod.mayKeep({
				method: 'GET',
				requestHeaders: new Headers({ cookie: 's=1' }),
				status: 200,
				responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
			}),
			false,
		);
		assert.equal(
			mod.mayKeep(
				{
					method: 'GET',
					requestHeaders: new Headers({ cookie: 's=1' }),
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
					requestHeaders: new Headers({ cookie: 's=1' }),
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

		// isPartCacheable requires strong ETag or Last-Modified
		assert.equal(
			mod.isPartCacheable({
				method: 'GET',
				requestHeaders: new Headers(),
				status: 206,
				responseHeaders: new Headers({
					'content-range': 'bytes 0-9/100',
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
					'content-range': 'bytes 0-9/100',
					etag: 'W/"weak"',
				}),
			}),
			false,
		);
		assert.equal(mod.contentRange('bytes 10-5/100'), null);
		assert.deepEqual(mod.contentRange('bytes 0-9/100'), {
			from: 0,
			to: 9,
			size: 100,
		});
	} finally {
		cleanup();
	}
});
