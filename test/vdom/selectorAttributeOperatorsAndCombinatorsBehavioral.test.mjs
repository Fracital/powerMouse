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
		tagName: tagName.toUpperCase(),
		localName: tagName.toLowerCase(),
		id: attrs.id ?? '',
		classList: Array.from(classes),
		hasClass: (name) => classes.has(name),
		parentElement: parent,
		parentNode: parent,
		children: [],
		previousElementSibling: null,
		getAttribute: (name) => (map.has(name) ? map.get(name) : null),
		hasAttribute: (name) => map.has(name),
		getAttributeNames: () => Array.from(map.keys()),
	};
	if (parent) {
		el.previousElementSibling =
			parent.children.length > 0
				? parent.children[parent.children.length - 1]
				: null;
		parent.children.push(el);
	}
	return el;
}

test('matchesSelector evaluates all attribute operators and case-insensitive flags', async () => {
	const { matchesSelector } = await loadModule();
	const el = makeEl('a', {
		href: 'https://Example.COM/docs/index.html',
		'data-tags': 'alpha beta gamma',
		lang: 'en-US',
		title: 'Hello World',
	});

	assert.equal(matchesSelector(el, '[lang|="en"]'), true);
	assert.equal(matchesSelector(el, '[lang|="fr"]'), false);
	assert.equal(matchesSelector(el, '[data-tags~="beta"]'), true);
	assert.equal(matchesSelector(el, '[data-tags~="bet"]'), false);
	assert.equal(matchesSelector(el, '[href^="https://"]'), true);
	assert.equal(matchesSelector(el, '[href$=".HTML" i]'), true);
	assert.equal(matchesSelector(el, '[href$=".HTML" s]'), false);
	assert.equal(matchesSelector(el, '[title*="lo Wo"]'), true);
	assert.equal(matchesSelector(el, '[href*="example.com" i]'), true);
});

test('matchesSelector evaluates descendant, child, adjacent, and general sibling combinators', async () => {
	const { matchesSelector } = await loadModule();
	const root = makeEl('div', { id: 'root' });
	const header = makeEl('h1', { class: 'title' }, root);
	const p1 = makeEl('p', { class: 'lead' }, root);
	const p2 = makeEl('p', { class: 'body' }, root);
	const span = makeEl('span', {}, p2);

	assert.equal(matchesSelector(header, '#root > h1.title'), true);
	assert.equal(matchesSelector(p1, 'h1 + p.lead'), true);
	assert.equal(matchesSelector(p2, 'h1 + p.body'), false);
	assert.equal(matchesSelector(p2, 'h1 ~ p.body'), true);
	assert.equal(matchesSelector(span, '#root p > span'), true);
	assert.equal(matchesSelector(span, '#root > span'), false);
});
