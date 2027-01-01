import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					askedRange,
					isPartCacheable,
					mayKeep,
					partitionedKey,
					credentialsKey,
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

test('askedRange and isPartCacheable validate Range syntax, suffix ranges, and strong validators', async () => {
	const { askedRange, isPartCacheable } = await loadCache();

	assert.equal(askedRange(null, 100), null);
	assert.deepEqual(askedRange('bytes=10-29', 100), {
		from: 10,
		to: 29,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=80-', 100), {
		from: 80,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=90-500', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=-10', 100), {
		from: 90,
		to: 99,
		size: 100,
	});
	assert.deepEqual(askedRange('bytes=-500', 100), {
		from: 0,
		to: 99,
		size: 100,
	});
	assert.equal(askedRange('bytes=100-120', 100), undefined);
	assert.equal(askedRange('items=0-10', 100), undefined);
	assert.equal(askedRange('bytes=0-1, 2-3', 100), undefined);

	assert.equal(
		isPartCacheable({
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
	// Weak ETag alone does not allow caching a partial response.
	assert.equal(
		isPartCacheable({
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
	assert.equal(
		isPartCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 206,
			responseHeaders: new Headers({
				'content-range': 'bytes 0-9/100',
				'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
			}),
		}),
		true,
	);
	assert.equal(
		isPartCacheable({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 206,
			responseHeaders: new Headers({
				'content-range': 'bytes 0-9/100',
				etag: '"strong"',
				'cache-control': 'no-store',
			}),
		}),
		false,
	);
});

test('mayKeep, partitionedKey, and credentialsKey enforce privacy and partitioning rules', async () => {
	const { mayKeep, partitionedKey, credentialsKey } = await loadCache();

	assert.equal(
		mayKeep({
			method: 'GET',
			requestHeaders: new Headers(),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		true,
	);
	assert.equal(
		mayKeep({
			method: 'GET',
			requestHeaders: new Headers({ cookie: 'sid=1' }),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'max-age=60' }),
		}),
		false,
	);
	assert.equal(
		mayKeep(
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
		mayKeep({
			method: 'GET',
			requestHeaders: new Headers({ authorization: 'Bearer x' }),
			status: 200,
			responseHeaders: new Headers({ 'cache-control': 'public, max-age=60' }),
		}),
		false,
	);

	assert.equal(credentialsKey(new Headers()), '');
	const k1 = credentialsKey(new Headers({ cookie: 'a=1' }));
	const k2 = credentialsKey(new Headers({ cookie: 'a=2' }));
	assert.ok(k1.length > 0 && k1 !== k2);

	const p1 = partitionedKey(
		'https://cdn.example/a.js',
		'https://site-a.example',
	);
	const p2 = partitionedKey(
		'https://cdn.example/a.js',
		'https://site-b.example',
	);
	assert.notEqual(p1, p2);
});
