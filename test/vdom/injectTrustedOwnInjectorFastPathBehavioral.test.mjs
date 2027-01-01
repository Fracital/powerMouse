import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/inject/trusted.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('isOwnInjector length gate and scratch buffer preserve hits, misses, UTF-8, and LRU eviction', async () => {
	const { markOwnInjector, isOwnInjector } = await loadModule();

	assert.equal(isOwnInjector('<style>a{}</style>'), false);

	// Same-length collision on length gate, distinct hashes
	const sameA = '<style>a{color:red}</style>';
	const sameB = '<style>b{color:tan}</style>';
	assert.equal(sameA.length, sameB.length);
	markOwnInjector(sameA);
	markOwnInjector(sameB);
	assert.equal(isOwnInjector(sameA), true);
	assert.equal(isOwnInjector(sameB), true);
	assert.equal(isOwnInjector('<style>c{color:red}</style>'), false);

	// Grow scratch buffer, then check smaller and UTF-8 strings
	const big = `<style>${'.x{margin:1px;}'.repeat(600)}</style>`;
	const utf8 = '<style>.hi::after{content:"\u{1f600}\u4e2d"}</style>';
	markOwnInjector(big);
	markOwnInjector(utf8);
	assert.equal(isOwnInjector(big), true);
	assert.equal(isOwnInjector(utf8), true);
	assert.equal(isOwnInjector(sameA), true);
	assert.equal(isOwnInjector(`${big} `), false);

	// Re-marking sameA refreshes its LRU position ahead of sameB
	markOwnInjector(sameA);
	for (let i = 0; i < 252; i++) {
		markOwnInjector(`<style>.k${i}{z-index:${i}}</style>`);
	}
	// Total marked so far: sameB, big, utf8, sameA, +252 = 256 (exact cap)
	assert.equal(isOwnInjector(sameB), true);
	assert.equal(isOwnInjector(sameA), true);

	// One more evicts sameB (oldest), leaving sameA's shared length live
	markOwnInjector('<style>.evict0{display:block}</style>');
	assert.equal(isOwnInjector(sameB), false);
	assert.equal(isOwnInjector(sameA), true);

	// Two more evict big and utf8
	markOwnInjector('<style>.evict1{display:inline}</style>');
	markOwnInjector('<style>.evict2{display:flex}</style>');
	assert.equal(isOwnInjector(big), false);
	assert.equal(isOwnInjector(utf8), false);
	assert.equal(isOwnInjector(sameA), true);

	// One more evicts sameA
	markOwnInjector('<style>.evict3{display:grid}</style>');
	assert.equal(isOwnInjector(sameA), false);
});
