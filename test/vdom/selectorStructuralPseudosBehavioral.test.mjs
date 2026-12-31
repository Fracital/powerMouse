import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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

function makeEl(tagName, attrs = {}, parent = null) {
	const map = new Map(Object.entries(attrs));
	const classes = new Set((attrs.class ?? '').split(/\s+/).filter(Boolean));
	const el = {
		nodeType: 1,
		tagName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		id: attrs.id ?? '',
		classList: Array.from(classes),
		hasClass: (name) => classes.has(name),
		parentElement: parent,
		parentNode: parent,
		children: [],
		childNodes: [],
		previousElementSibling: null,
		nextElementSibling: null,
		getAttribute: (name) => (map.has(name) ? map.get(name) : null),
		hasAttribute: (name) => map.has(name),
		getAttributeNames: () => Array.from(map.keys()),
	};
	if (parent) {
		const prev =
			parent.children.length > 0
				? parent.children[parent.children.length - 1]
				: null;
		el.previousElementSibling = prev;
		if (prev) prev.nextElementSibling = el;
		parent.children.push(el);
		parent.childNodes.push(el);
	}
	return el;
}

test('matchesSelector evaluates structural child and empty pseudos', async () => {
	const { matchesSelector } = await loadModule();
	const list = makeEl('ul');
	const a = makeEl('li', { class: 'a' }, list);
	const b = makeEl('li', { class: 'b' }, list);
	const c = makeEl('li', { class: 'c' }, list);
	const soloWrap = makeEl('div');
	const solo = makeEl('span', {}, soloWrap);

	assert.equal(matchesSelector(a, 'li:first-child'), true);
	assert.equal(matchesSelector(b, 'li:first-child'), false);
	assert.equal(matchesSelector(c, 'li:last-child'), true);
	assert.equal(matchesSelector(b, 'li:nth-child(2)'), true);
	assert.equal(matchesSelector(solo, 'span:only-child'), true);
	assert.equal(matchesSelector(a, 'li:only-child'), false);
	assert.equal(matchesSelector(a, 'li:empty'), true);
	assert.equal(matchesSelector(list, 'ul:empty'), false);
});

test('matchesSelector evaluates :not(), :is(), :where(), and :has()', async () => {
	const { matchesSelector } = await loadModule();
	const card = makeEl('article', { class: 'card' });
	makeEl('h2', { class: 'heading' }, card);
	const body = makeEl('p', { class: 'body' }, card);

	assert.equal(matchesSelector(card, 'article:is(.hero, .card)'), true);
	assert.equal(matchesSelector(card, 'article:where(.missing, .card)'), true);
	assert.equal(matchesSelector(body, 'p:not(.lead)'), true);
	assert.equal(matchesSelector(body, 'p:not(.body)'), false);
	assert.equal(matchesSelector(card, 'article:has(h2.heading)'), true);
	assert.equal(matchesSelector(card, 'article:has(img)'), false);
});
