import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					computeSpecificity,
					parseSelectorList,
					matchesParsedList,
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
		setClass(cls) {
			classes.clear();
			for (const c of cls.split(/\s+/).filter(Boolean)) classes.add(c);
			el.classList = Array.from(classes);
			if (cls) map.set('class', cls);
			else map.delete('class');
		},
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

test('ParentSiblingCache filtered index map activates past threshold and invalidates on DOM mutation', async () => {
	const { parseSelectorList, matchesParsedList } = await loadModule();
	const ul = makeEl('ul');
	const items = [];
	for (let i = 0; i < 24; i++) {
		items.push(makeEl('li', { class: i % 2 === 0 ? 'feat' : 'plain' }, ul));
	}
	const sel = parseSelectorList('li:nth-child(2n+1 of .feat)');
	const lastSel = parseSelectorList('li:nth-last-child(1 of .feat)');

	assert.equal(matchesParsedList(items[0], sel), true);
	assert.equal(matchesParsedList(items[2], sel), false);
	assert.equal(matchesParsedList(items[4], sel), true);
	assert.equal(matchesParsedList(items[22], lastSel), true);
	assert.equal(matchesParsedList(items[20], lastSel), false);

	// Append a new matching sibling (changes childNodes.length and lastChild).
	const added = makeEl('li', { class: 'feat' }, ul);
	assert.equal(matchesParsedList(added, lastSel), true);
	assert.equal(matchesParsedList(items[22], lastSel), false);
});

test('nested :has, :not, :is, and :where work with :nth-child(An+B of S) and specificity', async () => {
	const { computeSpecificity, matchesSelector } = await loadModule();
	assert.deepEqual(
		computeSpecificity(':nth-child(1 of :where(#hero.card))'),
		[0, 1, 0],
	);
	assert.deepEqual(
		computeSpecificity(':nth-child(1 of :is(#hero, .card))'),
		[1, 1, 0],
	);

	const ul = makeEl('ul');
	const a = makeEl('li', { class: 'skip' }, ul);
	const b = makeEl('li', { class: 'keep' }, ul);
	makeEl('span', { class: 'badge' }, b);
	const c = makeEl('li', { class: 'keep' }, ul);
	const d = makeEl('li', { class: 'alt' }, ul);
	makeEl('span', { class: 'badge' }, d);

	assert.equal(matchesSelector(a, 'li:nth-child(1 of li:not(.skip))'), false);
	assert.equal(matchesSelector(b, 'li:nth-child(1 of li:not(.skip))'), true);
	assert.equal(matchesSelector(c, 'li:nth-child(2 of li:not(.skip))'), true);
	assert.equal(
		matchesSelector(d, 'li:nth-child(2 of li:is(.keep, .alt):has(> .badge))'),
		true,
	);
	assert.equal(
		matchesSelector(c, 'li:nth-child(2 of li:is(.keep, .alt):has(> .badge))'),
		false,
	);
});
