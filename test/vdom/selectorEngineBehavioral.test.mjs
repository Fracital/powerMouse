import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseNthExpr,
					matchesNth,
					computeSpecificity,
					matchesSelector,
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

function makeEl(tag, attrs = {}, classes = [], children = []) {
	const attrMap = new Map(Object.entries(attrs));
	const classSet = new Set(classes);
	const el = {
		nodeType: 1,
		localName: tag.toLowerCase(),
		tagName: tag.toUpperCase(),
		id: attrs.id ?? '',
		parentNode: null,
		parentElement: null,
		previousElementSibling: null,
		nextElementSibling: null,
		childNodes: children,
		hasAttribute: (name) => attrMap.has(name.toLowerCase()),
		getAttribute: (name) => attrMap.get(name.toLowerCase()) ?? null,
		hasClass: (token) => classSet.has(token),
	};
	for (let i = 0; i < children.length; i++) {
		const c = children[i];
		c.parentNode = el;
		c.parentElement = el;
		c.previousElementSibling = i > 0 ? children[i - 1] : null;
		c.nextElementSibling = i + 1 < children.length ? children[i + 1] : null;
	}
	return el;
}

test('SelectorEngine parses nth expressions and computes specificity', async () => {
	const { parseNthExpr, matchesNth, computeSpecificity } = await loadModule();

	assert.deepEqual(parseNthExpr('odd'), { a: 2, b: 1 });
	assert.deepEqual(parseNthExpr('even'), { a: 2, b: 0 });
	assert.deepEqual(parseNthExpr('3'), { a: 0, b: 3 });
	assert.deepEqual(parseNthExpr('-n+3'), { a: -1, b: 3 });

	assert.equal(matchesNth(1, parseNthExpr('odd')), true);
	assert.equal(matchesNth(2, parseNthExpr('odd')), false);
	assert.equal(matchesNth(3, parseNthExpr('-n+3')), true);
	assert.equal(matchesNth(4, parseNthExpr('-n+3')), false);
	assert.equal(matchesNth(5, parseNthExpr('2n+1')), true);

	assert.deepEqual(computeSpecificity('*'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity('div'), [0, 0, 1]);
	assert.deepEqual(computeSpecificity('div.card'), [0, 1, 1]);
	assert.deepEqual(computeSpecificity('#app .card[data-x="1"]'), [1, 2, 0]);
	assert.deepEqual(computeSpecificity(':where(#app .card)'), [0, 0, 0]);
	assert.deepEqual(computeSpecificity(':is(div, #app)'), [1, 0, 0]);
	assert.deepEqual(computeSpecificity(':not(.a, #b)'), [1, 0, 0]);
});

test('SelectorEngine matches attributes, combinators, and structural/functional pseudos', async () => {
	const { matchesSelector } = await loadModule();

	const first = makeEl('li', { 'data-role': 'nav item', lang: 'en-US' }, ['a']);
	const second = makeEl('li', { id: 'mid', 'data-k': 'AbC' }, ['b']);
	const third = makeEl('li', { 'data-url': 'https://example.test/x.js' }, [
		'c',
	]);
	const list = makeEl(
		'ul',
		{ class: 'menu' },
		['menu'],
		[first, second, third],
	);
	const wrap = makeEl('section', { id: 'wrap' }, [], [list]);
	assert.ok(wrap);

	// Attribute operators
	assert.equal(matchesSelector(first, '[data-role~="nav"]'), true);
	assert.equal(matchesSelector(first, '[lang|="en"]'), true);
	assert.equal(matchesSelector(second, '[data-k="abc" i]'), true);
	assert.equal(matchesSelector(second, '[data-k="abc"]'), false);
	assert.equal(matchesSelector(third, '[data-url^="https://"]'), true);
	assert.equal(matchesSelector(third, '[data-url$=".js"]'), true);
	assert.equal(matchesSelector(third, '[data-url*="example.test"]'), true);

	// Combinators
	assert.equal(matchesSelector(second, '#wrap ul > li#mid'), true);
	assert.equal(matchesSelector(second, 'li.a + li.b'), true);
	assert.equal(matchesSelector(third, 'li.a ~ li.c'), true);
	assert.equal(matchesSelector(third, 'li.a + li.c'), false);

	// Structural & functional pseudos
	assert.equal(matchesSelector(first, ':first-child'), true);
	assert.equal(matchesSelector(third, ':last-child'), true);
	assert.equal(matchesSelector(second, ':nth-child(2)'), true);
	assert.equal(matchesSelector(second, ':empty'), true);
	assert.equal(matchesSelector(list, ':empty'), false);
	assert.equal(matchesSelector(second, ':not(.a, .c)'), true);
	assert.equal(matchesSelector(second, ':is(.a, #mid)'), true);
	assert.equal(matchesSelector(list, ':has(> li#mid)'), true);
	assert.equal(matchesSelector(first, 'div, li.a'), true);
});
