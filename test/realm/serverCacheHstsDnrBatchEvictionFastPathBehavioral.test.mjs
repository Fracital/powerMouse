import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('server cache, hsts, and dnr caches use single-iterator 1/8 batch eviction', () => {
	const cacheSrc = readFileSync('src/server/cache.ts', 'utf8');
	assert.ok(!cacheSrc.includes('SITE_PART_CACHE.keys().next().value'));
	assert.ok(!cacheSrc.includes('CACHE_CONTROL_CACHE.keys().next().value'));

	const hstsSrc = readFileSync('src/server/hsts.ts', 'utf8');
	assert.ok(!hstsSrc.includes('hstsParseCache.keys().next().value'));

	const dnrSrc = readFileSync('src/server/dnr.ts', 'utf8');
	assert.ok(!dnrSrc.includes('hostPatternCache.keys().next().value'));
});

test('partitionedKey, parseCacheControl, parseHsts, and hostPermissionMatches stay exact across cache eviction churn', async () => {
	const cache = await loadModule('src/server/cache.ts');
	const hsts = await loadModule('src/server/hsts.ts');
	const dnr = await loadModule('src/server/dnr.ts');

	// Churn SITE_PART_CACHE (>256) and verify output parity
	for (let i = 0; i < 320; i++) {
		const site = `https://s${i}.example`;
		const key = cache.partitionedKey('https://cdn.example/a.js', site, site);
		assert.ok(key.includes(encodeURIComponent(site)));
	}

	// Churn CACHE_CONTROL_CACHE (>512) and verify directive parsing
	for (let i = 0; i < 600; i++) {
		const dirs = cache.parseCacheControl(`public, max-age=${i}`);
		assert.equal(dirs.get('max-age'), String(i));
		assert.equal(dirs.has('public'), true);
	}

	// Churn hstsParseCache (>256) and verify parsed values
	for (let i = 0; i < 320; i++) {
		const parsed = hsts.parseHsts(`max-age=${i}; includeSubDomains`);
		assert.deepEqual(parsed, { maxAge: i, includeSubDomains: true });
	}
	assert.equal(hsts.parseHsts('invalid'), null);

	// Churn hostPatternCache (>256) and verify matching
	for (let i = 0; i < 320; i++) {
		const pat = `https://*.h${i}.example/*`;
		assert.equal(
			dnr.hostPermissionMatches(pat, new URL(`https://sub.h${i}.example/p`)),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches(pat, new URL(`https://other.example/p`)),
			false,
		);
	}
});
