import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseSelectorList } from './src/vdom/SelectorEngine.ts';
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

test('parseSelectorList retains 1500 unique selectors in cache without thrashing and evicts cleanly past 2048', async () => {
	const { parseSelectorList } = await loadSelectorEngine();

	// 1500 unique selectors stay cached (same array reference on repeat read).
	const firstRefs = [];
	for (let i = 0; i < 1500; i++) {
		firstRefs.push(parseSelectorList(`div.item-${i} > span.label-${i}`));
	}
	for (let i = 0; i < 1500; i++) {
		assert.equal(
			parseSelectorList(`div.item-${i} > span.label-${i}`),
			firstRefs[i],
		);
	}

	// Pushing past 2048 evicts oldest entries while keeping the newest cached.
	for (let i = 1500; i < 2200; i++) {
		parseSelectorList(`div.item-${i} > span.label-${i}`);
	}
	assert.notEqual(parseSelectorList('div.item-0 > span.label-0'), firstRefs[0]);
	assert.deepEqual(
		parseSelectorList('div.item-0 > span.label-0'),
		firstRefs[0],
	);
});
