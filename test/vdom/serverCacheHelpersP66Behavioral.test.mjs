import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					MEMORY_DESTINATIONS,
					parseCacheControl,
					alwaysRevalidated,
					hasValidator,
					freshnessLifetime,
					credentialsKey,
					isCacheable,
					contentRange,
					sameVersion,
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

test('cache.ts header classifiers handle directives, validators, freshness, and credentials', async () => {
	const {
		MEMORY_DESTINATIONS,
		parseCacheControl,
		alwaysRevalidated,
		hasValidator,
		freshnessLifetime,
		credentialsKey,
	} = await loadModule();

	assert.equal(MEMORY_DESTINATIONS.has('script'), true);
	assert.equal(MEMORY_DESTINATIONS.has('document'), false);

	const cc = parseCacheControl('public, max-age=120, must-revalidate');
	assert.equal(cc.get('max-age'), '120');
	assert.equal(cc.has('must-revalidate'), true);
	assert.equal(cc.has('public'), true);

	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
		true,
	);
	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'max-age=60' })),
		false,
	);

	assert.equal(hasValidator(200, new Headers({ etag: '"abc"' })), true);
	assert.equal(hasValidator(200, new Headers()), false);

	const now = Date.parse('Wed, 01 Jan 2025 00:00:00 GMT');
	assert.equal(
		freshnessLifetime(
			new Headers({
				'cache-control': 'max-age=30',
				expires: 'Thu, 02 Jan 2025 00:00:00 GMT',
			}),
			now,
		),
		30,
	);
	assert.equal(
		freshnessLifetime(
			new Headers({
				date: 'Wed, 01 Jan 2025 00:00:00 GMT',
				expires: 'Wed, 01 Jan 2025 00:02:00 GMT',
			}),
			now,
		),
		120,
	);

	const k1 = credentialsKey(new Headers({ authorization: 'Basic a' }));
	const k2 = credentialsKey(new Headers({ authorization: 'Basic b' }));
	assert.ok(k1.length > 0);
	assert.notEqual(k1, k2);
});

test('isCacheable, contentRange, and sameVersion enforce RFC 9111 semantics', async () => {
	const { isCacheable, contentRange, sameVersion } = await loadModule();

	assert.equal(
		isCacheable({
			method: 'GET',
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		true,
	);
	assert.equal(
		isCacheable({
			method: 'POST',
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		false,
	);
	assert.equal(
		isCacheable({
			method: 'GET',
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'no-store' }),
		}),
		false,
	);

	assert.deepEqual(contentRange('bytes 10-19/100'), {
		from: 10,
		to: 19,
		size: 100,
	});
	assert.equal(contentRange('bytes */100'), null);
	assert.equal(contentRange('items 0-5/10'), null);

	assert.equal(
		sameVersion(new Headers({ etag: '"v1"' }), new Headers({ etag: '"v1"' })),
		true,
	);
	assert.equal(
		sameVersion(new Headers({ etag: '"v1"' }), new Headers({ etag: '"v2"' })),
		false,
	);
	assert.equal(
		sameVersion(
			new Headers({ etag: 'W/"v1"' }),
			new Headers({ etag: 'W/"v1"' }),
		),
		true,
	);
});
