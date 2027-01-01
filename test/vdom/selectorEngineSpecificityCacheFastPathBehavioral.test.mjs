import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { computeSpecificity } from './src/vdom/SelectorEngine.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('computeSpecificity caches specificity tuples, isolates caller mutations, and evicts cleanly past 1024 entries', async () => {
	const { computeSpecificity } = await loadSelectorEngine();

	// Repeated complex selectors return exact [a, b, c] tuples.
	const first = computeSpecificity(
		'main#app > ul.nav li.active:hover a::before',
	);
	assert.deepEqual(first, [1, 3, 5]);

	// Mutating a returned tuple must not corrupt the cached entry.
	first[0] = 99;
	assert.deepEqual(
		computeSpecificity('main#app > ul.nav li.active:hover a::before'),
		[1, 3, 5],
	);

	// :where() has zero specificity; :is() takes the highest argument specificity.
	assert.deepEqual(computeSpecificity(':where(#id .cls div)'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity(':is(div, #hero .card)'), [1, 1, 0]);
	assert.deepEqual(computeSpecificity('div, #nav > a.link'), [1, 1, 1]);

	// Evict past 1024-entry cache limit and confirm accuracy.
	for (let i = 0; i < 1050; i++) {
		assert.deepEqual(computeSpecificity(`div.c${i} > span`), [0, 1, 2]);
	}
	assert.deepEqual(computeSpecificity('div.c0 > span'), [0, 1, 2]);
});
