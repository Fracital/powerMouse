import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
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

test('computeSpecificity includes maxSpecificity of the of-selector list', async () => {
	const { computeSpecificity } = await loadModule();
	assert.deepEqual(computeSpecificity('a:nth-child(2n+1 of .item)'), [0, 2, 1]);
	assert.deepEqual(
		computeSpecificity('li:nth-last-child(1 of #hero, .card)'),
		[1, 1, 1],
	);
	assert.throws(
		() => computeSpecificity('li:nth-child(2n++1 of .item)'),
		SyntaxError,
	);
});

test('matchesSelector filters siblings for :nth-child(An+B of S) and :nth-last-child(An+B of S)', async () => {
	const { matchesSelector } = await loadModule();
	const ul = makeEl('ul');
	const s1 = makeEl('li', { class: 'skip' }, ul);
	const i1 = makeEl('li', { class: 'item' }, ul);
	const s2 = makeEl('li', { class: 'skip' }, ul);
	const i2 = makeEl('li', { class: 'item' }, ul);
	const i3 = makeEl('li', { class: 'item' }, ul);

	assert.equal(matchesSelector(s1, 'li:nth-child(odd of .item)'), false);
	assert.equal(matchesSelector(i1, 'li:nth-child(odd of .item)'), true);
	assert.equal(matchesSelector(s2, 'li:nth-child(odd of .item)'), false);
	assert.equal(matchesSelector(i2, 'li:nth-child(odd of .item)'), false);
	assert.equal(matchesSelector(i3, 'li:nth-child(odd of .item)'), true);

	assert.equal(matchesSelector(i2, 'li:nth-child(2 OF .item)'), true);
	assert.equal(matchesSelector(i3, 'li:nth-last-child(1 of .item)'), true);
	assert.equal(matchesSelector(i2, 'li:nth-last-child(2 of .item)'), true);
	assert.equal(matchesSelector(i1, 'li:nth-last-child(1 of .item)'), false);
});
