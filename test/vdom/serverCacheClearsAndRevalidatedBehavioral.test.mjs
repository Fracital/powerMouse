import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/cache.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { clearsCache, alwaysRevalidated } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#cache-clears-w781`
);

test('clearsCache matches quoted cache and wildcard tokens only', () => {
	assert.equal(clearsCache(null), false);
	assert.equal(clearsCache(''), false);
	assert.equal(clearsCache('"cookies", "storage"'), false);
	assert.equal(clearsCache('cache'), false);
	assert.equal(clearsCache('*'), false);
	assert.equal(clearsCache('"cache"'), true);
	assert.equal(clearsCache(' "cookies" , "cache" '), true);
	assert.equal(clearsCache('"*"'), true);
	assert.equal(clearsCache('"cookies", "*"'), true);
});

test('alwaysRevalidated triggers on unqualified no-cache and Pragma: no-cache', () => {
	assert.equal(alwaysRevalidated(new Headers()), false);
	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'max-age=0' })),
		false,
	);
	assert.equal(
		alwaysRevalidated(
			new Headers({ 'cache-control': 'no-cache="set-cookie"' }),
		),
		false,
	);
	assert.equal(
		alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
		true,
	);
	assert.equal(
		alwaysRevalidated(
			new Headers({ 'cache-control': 'public, no-cache, max-age=60' }),
		),
		true,
	);
	assert.equal(alwaysRevalidated(new Headers({ pragma: 'no-cache' })), true);
	assert.equal(
		alwaysRevalidated(
			new Headers({ 'cache-control': 'max-age=3600', pragma: 'No-Cache' }),
		),
		true,
	);
});
