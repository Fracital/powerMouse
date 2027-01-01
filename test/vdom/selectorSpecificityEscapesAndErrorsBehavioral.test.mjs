import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					computeSpecificity,
					matchesSelector,
					parseSelectorList,
				} from './src/vdom/SelectorEngine.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeEl(tag, id = '', classes = [], attrs = {}) {
	const cls = new Set(classes);
	const map = new Map(Object.entries(attrs));
	if (id) map.set('id', id);
	return {
		nodeType: 1,
		localName: tag,
		tagName: tag.toUpperCase(),
		id,
		parentNode: null,
		parentElement: null,
		previousElementSibling: null,
		nextElementSibling: null,
		childNodes: [],
		hasAttribute: (n) => map.has(n),
		getAttribute: (n) => (map.has(n) ? map.get(n) : null),
		hasClass: (c) => cls.has(c),
	};
}

test('SelectorEngine computes specificity accurately including :where, :is, :not, and :has', async () => {
	const { computeSpecificity } = await loadSelectorEngine();

	assert.deepEqual(computeSpecificity('*'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity('div'), [0, 0, 1]);
	assert.deepEqual(computeSpecificity('div.card[data-x]'), [0, 2, 1]);
	assert.deepEqual(computeSpecificity('#app .card > p'), [1, 1, 1]);
	assert.deepEqual(computeSpecificity(':where(#app, .card, p)'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity(':is(#app, .card)'), [1, 0, 0]);
	assert.deepEqual(computeSpecificity(':not(.a, #b)'), [1, 0, 0]);
	assert.deepEqual(computeSpecificity('div:has(> .badge)'), [0, 1, 1]);
	assert.deepEqual(computeSpecificity('div::before'), [0, 0, 2]);
});

test('SelectorEngine matches escaped identifiers, selector lists, and rejects invalid syntax', async () => {
	const { matchesSelector, parseSelectorList } = await loadSelectorEngine();
	const el = makeEl('div', 'foo.bar', ['sm:flex'], { 'data-x': 'a"b' });

	assert.equal(matchesSelector(el, '#foo\\.bar'), true);
	assert.equal(matchesSelector(el, '.sm\\:flex'), true);
	assert.equal(matchesSelector(el, '[data-x="a\\"b"]'), true);
	assert.equal(matchesSelector(el, 'span, .sm\\:flex, #missing'), true);
	assert.equal(matchesSelector(el, 'span, .missing'), false);

	const list = parseSelectorList('div, .a, #d1');
	assert.equal(list.length, 3);

	for (const bad of [
		'',
		'   ',
		'div,',
		'div >',
		'[[[bad',
		':unknown-pseudo-xyz',
		':not(:unknown-pseudo-xyz)',
	]) {
		assert.throws(
			() => parseSelectorList(bad),
			SyntaxError,
			`Expected SyntaxError for ${JSON.stringify(bad)}`,
		);
	}
});
