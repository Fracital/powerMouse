import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const src = fs.readFileSync(
	path.resolve('src/inject/dom/obfuscateDomHooks.ts'),
	'utf8',
);
assert.ok(
	!src.includes('keys().next().value'),
	'all single-entry keys().next().value evictions must be replaced',
);
assert.equal(
	src.split('evictBatch(').length - 1,
	5,
	'expected 5 evictBatch call sites',
);

const start = src.indexOf('const evictBatch =');
const end = src.indexOf('\n\tconst obfId =');
assert.ok(start >= 0 && end > start, 'evictBatch/memoStr block not found');
const built = esbuild.transformSync(
	`${src.slice(start, end)}\nexport { evictBatch, memoStr };`,
	{ loader: 'ts', target: 'es2022' },
);
const { evictBatch, memoStr } = await import(
	`data:text/javascript;base64,${Buffer.from(built.code).toString('base64')}`
);

test('evictBatch drops 1/8 oldest entries in FIFO order and keeps size bounded', () => {
	const cache = new Map();
	for (let i = 0; i < 64; i++) cache.set(`k${i}`, i);
	evictBatch(cache, 64);
	// 64 >> 3 === 8 oldest entries removed (k0..k7), k8..k63 retained.
	assert.equal(cache.size, 56);
	assert.equal(cache.has('k0'), false);
	assert.equal(cache.has('k7'), false);
	assert.equal(cache.has('k8'), true);
	assert.equal(cache.has('k63'), true);

	// Small limit still removes at least 1 entry.
	const tiny = new Map([['a', 1]]);
	evictBatch(tiny, 1);
	assert.equal(tiny.size, 0);
});

test('memoStr caches values up to limit and maxLen while evicting in batches', () => {
	let calls = 0;
	const fn = memoStr(16, 10, (v) => {
		calls++;
		return v.toUpperCase();
	});
	assert.equal(fn(''), '');
	assert.equal(calls, 0);
	for (let i = 0; i < 20; i++) {
		assert.equal(fn(`a${i}`), `A${i}`);
	}
	assert.equal(calls, 20);
	// Recent key is still cached; long key bypasses cache.
	assert.equal(fn('a19'), 'A19');
	assert.equal(calls, 20);
	assert.equal(fn('01234567890'), '01234567890');
	assert.equal(calls, 21);
});
