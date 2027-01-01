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

test('tryParseSimpleSelector fast path matches full parser AST for simple and fallback selectors', async () => {
	const { parseSelectorList } = await loadSelectorEngine();

	assert.deepEqual(parseSelectorList('div'), [
		{
			compounds: [
				{
					universal: false,
					tag: 'div',
					ids: [],
					classes: [],
					attrs: [],
					pseudos: [],
				},
			],
			combinators: [],
		},
	]);
	assert.deepEqual(parseSelectorList('article#Hero.card.Featured'), [
		{
			compounds: [
				{
					universal: false,
					tag: 'article',
					ids: ['Hero'],
					classes: ['card', 'Featured'],
					attrs: [],
					pseudos: [],
				},
			],
			combinators: [],
		},
	]);
	assert.deepEqual(parseSelectorList('.only-class'), [
		{
			compounds: [
				{
					universal: false,
					tag: null,
					ids: [],
					classes: ['only-class'],
					attrs: [],
					pseudos: [],
				},
			],
			combinators: [],
		},
	]);

	// Uppercase tag falls back and lowercases identically.
	assert.equal(parseSelectorList('DIV')[0].compounds[0].tag, 'div');
	// Complex selectors and invalid syntax fall back cleanly.
	assert.equal(parseSelectorList('div > span.x')[0].combinators.length, 1);
	assert.throws(() => parseSelectorList('.'));
	assert.deepEqual(parseSelectorList('#123')[0].compounds[0].ids, ['123']);
	assert.throws(() => parseSelectorList(''));
});
