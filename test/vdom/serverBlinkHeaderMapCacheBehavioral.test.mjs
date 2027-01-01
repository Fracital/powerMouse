import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBlinkHeaderMap() {
	const entry = path.resolve('src/server/blinkHeaderMap.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('blinkHeaderHash returns identical cached values across direct, mixed-case, and eviction paths', async () => {
	const { blinkHeaderHash } = await loadBlinkHeaderMap();

	const h1 = blinkHeaderHash('content-type');
	assert.equal(typeof h1, 'number');
	assert.ok(h1 > 0 && h1 <= 0xffffff);
	// Direct cache hit
	assert.equal(blinkHeaderHash('content-type'), h1);
	// Lowercased cache hit
	assert.equal(blinkHeaderHash('Content-Type'), h1);
	assert.equal(blinkHeaderHash('CONTENT-TYPE'), h1);

	// Single-char path
	const hs = blinkHeaderHash('x');
	assert.equal(blinkHeaderHash('X'), hs);

	// Evict past MAX_HASH_CACHE (1024) and confirm recomputed hash matches
	for (let i = 0; i < 1100; i++) {
		blinkHeaderHash(`x-cache-evict-${i}`);
	}
	assert.equal(blinkHeaderHash('content-type'), h1);
});

test('blinkHeaderMapOrder returns stable cached order across hits and eviction', async () => {
	const { blinkHeaderMapOrder } = await loadBlinkHeaderMap();

	assert.deepEqual(blinkHeaderMapOrder([]), []);
	assert.deepEqual(blinkHeaderMapOrder(['host']), ['host']);

	const names = ['host', 'accept', 'user-agent', 'accept-encoding', 'cookie'];
	const first = blinkHeaderMapOrder(names);
	assert.equal(first.length, names.length);
	assert.deepEqual([...first].sort(), [...names].sort());

	// Cache hit returns identical array
	const second = blinkHeaderMapOrder(names);
	assert.deepEqual(second, first);

	// Evict past MAX_ORDER_CACHE (256) and confirm recomputed order matches
	for (let i = 0; i < 280; i++) {
		blinkHeaderMapOrder([`x-a-${i}`, `x-b-${i}`]);
	}
	assert.deepEqual(blinkHeaderMapOrder(names), first);
});
