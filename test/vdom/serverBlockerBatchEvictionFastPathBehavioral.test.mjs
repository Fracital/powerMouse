import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function extractEvictBlock(src, anchor) {
	const at = src.indexOf(anchor);
	assert.ok(at >= 0, `anchor not found: ${anchor}`);
	const end = src.indexOf('\n\t\t\t}', at);
	assert.ok(end > at, `block end not found for ${anchor}`);
	return src.slice(at, end + 5);
}

test('server/blocker.ts and remoteBlocker.ts batch-evict FIFO caches without keys().next().value', () => {
	const blockerSrc = fs.readFileSync(
		path.resolve('src/server/blocker.ts'),
		'utf8',
	);
	const remoteSrc = fs.readFileSync(
		path.resolve('src/server/remoteBlocker.ts'),
		'utf8',
	);

	assert.ok(!blockerSrc.includes('#checkCache.keys().next()'));
	assert.ok(!blockerSrc.includes('#cosmeticCache.keys().next()'));
	assert.ok(!remoteSrc.includes('#decideCache.keys().next()'));

	const checkBlock = extractEvictBlock(
		blockerSrc,
		'if (this.#checkCache.size >= 512) {',
	).replaceAll('this.#checkCache', 'cache');
	const cosmeticBlock = extractEvictBlock(
		blockerSrc,
		'if (this.#cosmeticCache.size >= 64) {',
	).replaceAll('this.#cosmeticCache', 'cache');
	const decideBlock = extractEvictBlock(
		remoteSrc,
		'if (this.#decideCache.size >= 512) {',
	).replaceAll('this.#decideCache', 'cache');

	for (const [block, cap, expectedDrop] of [
		[checkBlock, 512, 64],
		[cosmeticBlock, 64, 8],
		[decideBlock, 512, 64],
	]) {
		const run = new Function('cache', block);
		const cache = new Map();
		for (let i = 0; i < cap; i++) cache.set(`k${i}`, i);
		run(cache);
		assert.equal(cache.size, cap - expectedDrop);
		assert.equal(cache.has('k0'), false);
		assert.equal(cache.has(`k${expectedDrop - 1}`), false);
		assert.equal(cache.has(`k${expectedDrop}`), true);
		assert.equal(cache.has(`k${cap - 1}`), true);
	}
});
