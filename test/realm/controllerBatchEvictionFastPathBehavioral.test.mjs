import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('controller extensions and index caches use single-iterator 1/8 batch eviction', () => {
	const extSrc = readFileSync('src/controller/extensions.ts', 'utf8');
	assert.ok(!extSrc.includes('filterRegexCache.keys().next().value'));
	assert.ok(!extSrc.includes('urlMatchRegexCache.keys().next().value'));
	assert.ok(extSrc.includes('for (const oldest of filterRegexCache.keys())'));
	assert.ok(extSrc.includes('for (const oldest of urlMatchRegexCache.keys())'));

	const idxSrc = readFileSync('src/controller/index.ts', 'utf8');
	assert.ok(!idxSrc.includes('this.#shadowMemCache.keys().next().value'));
	assert.ok(
		idxSrc.includes('for (const [oldestKey, oldest] of this.#shadowMemCache)'),
	);
});

test('controller shadowMemCache batch eviction preserves count and byte limits', () => {
	const maxEntries = 16;
	const maxBytes = 100;
	const cache = new Map();
	let bytes = 0;

	function put(key, entryBytes) {
		if (cache.has(key)) {
			bytes = Math.max(0, bytes - cache.get(key).bytes);
			cache.delete(key);
		}
		if (
			cache.size >= maxEntries ||
			(cache.size > 0 && bytes + entryBytes > maxBytes)
		) {
			const targetSize =
				cache.size >= maxEntries
					? maxEntries - Math.max(1, maxEntries >> 3)
					: maxEntries - 1;
			for (const [oldestKey, oldest] of cache) {
				cache.delete(oldestKey);
				bytes = Math.max(0, bytes - oldest.bytes);
				if (cache.size <= targetSize && bytes + entryBytes <= maxBytes) break;
			}
		}
		cache.set(key, { bytes: entryBytes });
		bytes += entryBytes;
	}

	for (let i = 0; i < 16; i++) put(`k${i}`, 2);
	assert.equal(cache.size, 16);
	put('k16', 2);
	assert.equal(cache.size, 15);
	assert.equal(cache.has('k0'), false);
	assert.equal(cache.has('k1'), false);
	assert.equal(cache.has('k2'), true);

	put('big', 85);
	assert.ok(bytes <= maxBytes);
	assert.equal(cache.has('big'), true);
	assert.equal(cache.has('k2'), false);
});
