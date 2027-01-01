import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('StompRealm uses single-iterator batch eviction instead of keys().next().value', () => {
	const src = readFileSync('src/realm/StompRealm.ts', 'utf8');
	assert.equal(
		src.includes('keys().next().value'),
		false,
		'expected all keys().next().value eviction sites in StompRealm.ts to be converted',
	);
	assert.ok(
		src.includes(
			'for (const [oldestKey, oldest] of SHARED_PRELOWERED_FN_CACHE)',
		),
	);
	assert.ok(
		src.includes('for (const [oldestKey, oldest] of compartmentFnCache)'),
	);
	assert.ok(
		src.includes('for (const [oldestKey, oldest] of this.#compileCache)'),
	);
	assert.ok(src.includes('for (const oldest of this.#l1EvalCache.keys())'));
});

test('single-iterator batch eviction preserves FIFO order and byte budget invariants', () => {
	const maxEntries = 16;
	const maxBytes = 100;
	const map = new Map();
	let bytes = 0;

	function insert(key, entryBytes) {
		if (
			map.size >= maxEntries ||
			(map.size > 0 && bytes + entryBytes > maxBytes)
		) {
			const targetSize =
				map.size >= maxEntries
					? maxEntries - Math.max(1, maxEntries >> 3)
					: maxEntries - 1;
			for (const [oldestKey, oldest] of map) {
				map.delete(oldestKey);
				bytes = Math.max(0, bytes - oldest.bytes);
				if (map.size <= targetSize && bytes + entryBytes <= maxBytes) break;
			}
		}
		map.set(key, { bytes: entryBytes });
		bytes += entryBytes;
	}

	// Count-cap eviction drops 1/8 (2 entries) of oldest keys in one pass
	for (let i = 0; i < 16; i++) insert(`k${i}`, 1);
	assert.equal(map.size, 16);
	insert('k16', 1);
	assert.equal(map.size, 15);
	assert.equal(map.has('k0'), false);
	assert.equal(map.has('k1'), false);
	assert.equal(map.has('k2'), true);
	assert.equal(map.has('k16'), true);

	// Byte-budget eviction drops oldest entries until new entry fits
	insert('big', 90);
	assert.ok(bytes <= maxBytes);
	assert.equal(map.has('big'), true);
	assert.equal(map.has('k2'), false);
});
