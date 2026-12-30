import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDirectCache() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeEntry(url, size) {
	return {
		url,
		status: 200,
		statusText: 'OK',
		contentType: 'text/javascript',
		headers: {},
		bytes: new Uint8Array(0),
		size,
		expiresAt: 0,
	};
}

test('DirectCache ignores non-finite or negative size/ttl/delta without corrupting accounting', async () => {
	const { DirectCache } = await loadDirectCache();
	const cache = new DirectCache(1000, 60_000);

	// Non-finite or negative entry sizes must not enter the cache.
	for (const badSize of [NaN, Infinity, -Infinity, -10]) {
		cache.set(
			`https://example.com/bad-size-${badSize}.js`,
			makeEntry('u', badSize),
		);
	}
	assert.equal(cache.stats().entries, 0);
	assert.equal(cache.stats().bytesCached, 0);

	// Non-finite or non-positive TTLs must not enter the cache.
	for (const badTtl of [NaN, Infinity, -Infinity, 0, -500]) {
		cache.set(
			`https://example.com/bad-ttl-${badTtl}.js`,
			makeEntry('u', 100),
			badTtl,
		);
	}
	assert.equal(cache.stats().entries, 0);
	assert.equal(cache.stats().bytesCached, 0);

	// Valid entry plus invalid addBytes deltas must preserve finite accounting.
	const okUrl = 'https://example.com/ok.js';
	cache.set(okUrl, makeEntry(okUrl, 100), 60_000);
	assert.equal(cache.stats().entries, 1);
	assert.equal(cache.stats().bytesCached, 100);

	for (const badDelta of [NaN, Infinity, -Infinity, 0, -50]) {
		cache.addBytes(okUrl, badDelta);
	}
	assert.equal(cache.stats().bytesCached, 100);
	assert.equal(cache.get(okUrl)?.size, 100);
});
