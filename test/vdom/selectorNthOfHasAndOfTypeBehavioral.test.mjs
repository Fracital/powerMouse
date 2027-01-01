import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { matchesSelector } from './src/vdom/SelectorEngine.ts';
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

function makeEl(tag, id = '', classes = []) {
	const clsSet = new Set(classes);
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
		hasAttribute: (n) => n === 'id' && id.length > 0,
		getAttribute: (n) => (n === 'id' ? id || null : null),
		hasClass: (c) => clsSet.has(c),
	};
}

function attach(parent, children) {
	parent.childNodes = children;
	for (let i = 0; i < children.length; i++) {
		children[i].parentNode = parent;
		children[i].parentElement = parent;
		children[i].previousElementSibling = i > 0 ? children[i - 1] : null;
		children[i].nextElementSibling =
			i + 1 < children.length ? children[i + 1] : null;
	}
	return parent;
}

test(':nth-child(An+B of S) and :nth-last-child(An+B of S) filter matching siblings (E139)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const items = [
		makeEl('li', 'i0', ['hit']),
		makeEl('li', 'i1'),
		makeEl('li', 'i2', ['hit']),
		makeEl('li', 'i3'),
		makeEl('li', 'i4', ['hit']),
	];
	attach(makeEl('ul'), items);

	const oddHit = items
		.filter((el) => matchesSelector(el, 'li:nth-child(odd of .hit)'))
		.map((el) => el.id);
	const secondHit = items
		.filter((el) => matchesSelector(el, 'li:nth-child(2 of .hit)'))
		.map((el) => el.id);
	const lastHit = items
		.filter((el) => matchesSelector(el, 'li:nth-last-child(1 of .hit)'))
		.map((el) => el.id);

	assert.deepEqual(oddHit, ['i0', 'i4']);
	assert.deepEqual(secondHit, ['i2']);
	assert.deepEqual(lastHit, ['i4']);
});

test(':has() relational pseudo-class matches relative child, descendant, and sibling selectors (E140)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const cardWithDirectSpan = attach(makeEl('div', 'c1'), [
		makeEl('span', 's1'),
		makeEl('p', 'p1'),
	]);
	const cardWithNestedSpan = attach(makeEl('div', 'c2'), [
		attach(makeEl('section', 'sec'), [makeEl('span', 's2')]),
	]);
	const cardWithoutSpan = attach(makeEl('div', 'c3'), [makeEl('p', 'p3')]);

	assert.equal(matchesSelector(cardWithDirectSpan, ':has(> span)'), true);
	assert.equal(matchesSelector(cardWithNestedSpan, ':has(> span)'), false);
	assert.equal(matchesSelector(cardWithNestedSpan, ':has(span)'), true);
	assert.equal(matchesSelector(cardWithoutSpan, ':not(:has(span))'), true);
	assert.equal(matchesSelector(cardWithDirectSpan, ':not(:has(span))'), false);

	const lead = makeEl('h2', 'h');
	const mid = makeEl('div', 'm');
	const tail = makeEl('p', 't');
	attach(makeEl('article'), [lead, mid, tail]);

	assert.equal(matchesSelector(mid, ':has(+ p)'), true);
	assert.equal(matchesSelector(lead, ':has(+ p)'), false);
	assert.equal(matchesSelector(lead, ':has(~ p)'), true);
});

test('*-of-type pseudo-classes count only same-tag siblings (E141)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const d1 = makeEl('div', 'd1');
	const p1 = makeEl('p', 'p1');
	const s1 = makeEl('span', 's1');
	const p2 = makeEl('p', 'p2');
	const p3 = makeEl('p', 'p3');
	attach(makeEl('section'), [d1, p1, s1, p2, p3]);

	assert.equal(matchesSelector(p2, ':nth-of-type(2)'), true);
	assert.equal(matchesSelector(p1, ':nth-of-type(2)'), false);
	assert.equal(matchesSelector(p2, ':nth-last-of-type(2)'), true);
	assert.equal(matchesSelector(p3, ':nth-last-of-type(2)'), false);
	assert.equal(matchesSelector(d1, '*:only-of-type'), true);
	assert.equal(matchesSelector(s1, '*:only-of-type'), true);
	assert.equal(matchesSelector(p1, '*:only-of-type'), false);
	assert.equal(matchesSelector(p1, ':first-of-type'), true);
	assert.equal(matchesSelector(p3, ':last-of-type'), true);
});
