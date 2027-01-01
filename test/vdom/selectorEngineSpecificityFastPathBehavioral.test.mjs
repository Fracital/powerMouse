import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/SelectorEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('computeSpecificity matches parseSelectorList + maxSpecificity across simple and complex selectors', async () => {
	const { computeSpecificity, maxSpecificity, parseSelectorList } =
		await loadSelectorEngine();
	const cases = [
		'*',
		'div',
		'.card',
		'#app',
		'div.card.active',
		'div#app.card',
		'  header > nav + ul ~ li a.link  ',
		'*.foo#bar',
		'a, #b, .c.d',
		'div:where(.a, #b)',
		'div:is(.a, #b)',
		'div:not(.a, .b.c)',
		'div:has(> .child)',
		'li:nth-child(2n+1 of .item)',
		'a[href^="https://"]:hover::before',
		'div\\:escaped.cls',
	];
	for (const sel of cases) {
		assert.deepEqual(
			computeSpecificity(sel),
			maxSpecificity(parseSelectorList(sel)),
			`mismatch on ${sel}`,
		);
	}
	// Mutating returned tuple must not corrupt the cached value.
	const first = computeSpecificity('div#app.card');
	assert.deepEqual(first, [1, 1, 1]);
	first[0] = 99;
	assert.deepEqual(computeSpecificity('div#app.card'), [1, 1, 1]);
});

test('computeSpecificity throws SyntaxError on invalid simple selectors via parser fallback', async () => {
	const { computeSpecificity } = await loadSelectorEngine();
	for (const bad of ['div..foo', 'div >', '> div', 'div#', '']) {
		assert.throws(() => computeSpecificity(bad), SyntaxError);
	}
});
