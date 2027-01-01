import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/SelectorEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('computeSpecificity caches up to 2048 selectors and isolates returned tuples from caller mutation', async () => {
	const { computeSpecificity } = await loadSelectorEngine();

	const s0 = computeSpecificity('#app .card[data-x="1"]:hover');
	assert.deepEqual(s0, [1, 3, 0]);
	// Mutating the returned tuple must not corrupt the cached value.
	s0[0] = 99;
	assert.deepEqual(
		computeSpecificity('#app .card[data-x="1"]:hover'),
		[1, 3, 0],
	);

	// Verify 2000 unique selectors stay accurate (no cliff inside SPECIFICITY_CACHE_MAX=2048).
	for (let i = 0; i < 2000; i++) {
		const sel = `div.c${i}:not(.disabled) > span#s${i}`;
		assert.deepEqual(computeSpecificity(sel), [1, 2, 2]);
	}
	// Overflow past 2048 evicts cleanly without stale or wrong tuples.
	for (let i = 2000; i < 2100; i++) {
		const sel = `ul li.item${i} a`;
		assert.deepEqual(computeSpecificity(sel), [0, 1, 3]);
	}
	assert.deepEqual(
		computeSpecificity('#app .card[data-x="1"]:hover'),
		[1, 3, 0],
	);
});
