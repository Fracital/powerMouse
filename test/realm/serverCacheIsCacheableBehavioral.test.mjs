import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/cache.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

const ENTRY_LIMIT = 24 * 1024 * 1024;

test('isCacheable enforces method, status, no-store, content-length, validator, and Vary: * rules', async () => {
	const { isCacheable } = await loadCache();

	const check = (method, status, headers) =>
		isCacheable({
			method,
			status,
			responseHeaders: new Headers(headers),
		});

	// GET 200 ok; POST 200 rejected
	assert.equal(check('GET', 200, { 'content-length': '100' }), true);
	assert.equal(check('POST', 200, { 'content-length': '100' }), false);

	// no-store rejected
	assert.equal(
		check('GET', 200, {
			'content-length': '100',
			'cache-control': 'public, no-store',
		}),
		false,
	);

	// 1xx, 206, 304 rejected
	assert.equal(check('GET', 101, { 'content-length': '0' }), false);
	assert.equal(check('GET', 206, { 'content-length': '50' }), false);
	assert.equal(check('GET', 304, { 'content-length': '0' }), false);

	// Oversized, negative, or non-finite content-length rejected
	assert.equal(
		check('GET', 200, { 'content-length': String(ENTRY_LIMIT) }),
		true,
	);
	assert.equal(
		check('GET', 200, { 'content-length': String(ENTRY_LIMIT + 1) }),
		false,
	);
	assert.equal(check('GET', 200, { 'content-length': '-1' }), false);
	assert.equal(check('GET', 200, { 'content-length': 'abc' }), false);

	// Vary: * rejected unless a validator is present
	assert.equal(check('GET', 200, { 'content-length': '10', vary: '*' }), false);
	assert.equal(
		check('GET', 200, {
			'content-length': '10',
			vary: '*',
			etag: '"v1"',
		}),
		true,
	);
});
