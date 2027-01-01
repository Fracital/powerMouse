import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseCacheControl,
					alwaysRevalidated,
					hasValidator,
					freshnessLifetime,
					isCacheable,
					contentRange,
					sameVersion,
					clearsCache,
				} from './src/server/cache.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('cache.ts parses Cache-Control directives, freshness, and revalidation flags', async () => {
	const {
		parseCacheControl,
		alwaysRevalidated,
		hasValidator,
		freshnessLifetime,
	} = await loadCache();

	const cc = parseCacheControl(
		'public, max-age=120, s-maxage=60, stale-while-revalidate=30',
	);
	assert.equal(cc.has('public'), true);
	assert.equal(cc.get('max-age'), '120');
	assert.equal(cc.get('s-maxage'), '60');
	assert.equal(cc.get('stale-while-revalidate'), '30');
	assert.equal(parseCacheControl(null).size, 0);

	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
		true,
	);
	assert.equal(alwaysRevalidated(new Headers({ pragma: 'no-cache' })), true);
	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'max-age=60' })),
		false,
	);

	assert.equal(hasValidator(200, new Headers({ etag: '"v1"' })), true);
	assert.equal(
		hasValidator(
			200,
			new Headers({ 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }),
		),
		true,
	);
	assert.equal(hasValidator(200, new Headers()), false);

	const now = Date.parse('2025-01-01T00:00:00Z');
	assert.equal(
		freshnessLifetime(
			new Headers({ 'cache-control': 'max-age=300' }),
			200,
			now,
		),
		300,
	);
	assert.equal(
		freshnessLifetime(new Headers({ 'cache-control': 'no-store' }), 200, now),
		null,
	);
	assert.equal(
		freshnessLifetime(
			new Headers({ expires: 'Wed, 01 Jan 2025 00:02:00 GMT' }),
			200,
			now,
		),
		120,
	);
});

test('cache.ts evaluates isCacheable, contentRange, sameVersion, and clearsCache', async () => {
	const { isCacheable, contentRange, sameVersion, clearsCache } =
		await loadCache();

	assert.equal(
		isCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		true,
	);
	assert.equal(
		isCacheable({
			method: 'POST',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ vary: '*' }),
		}),
		false,
	);

	assert.deepEqual(contentRange('bytes 0-99/500'), {
		from: 0,
		to: 99,
		size: 500,
	});
	assert.equal(contentRange('bytes */500'), null);
	assert.equal(contentRange(null), null);

	assert.equal(
		sameVersion(
			new Headers({ etag: 'W/"v1"' }),
			new Headers({ etag: 'W/"v1"' }),
		),
		true,
	);
	assert.equal(
		sameVersion(new Headers({ etag: '"v1"' }), new Headers({ etag: '"v2"' })),
		false,
	);

	assert.equal(clearsCache('"cache"'), true);
	assert.equal(clearsCache('"*"'), true);
	assert.equal(clearsCache('"cookies"'), false);
	assert.equal(clearsCache(null), false);
});
