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
	const cls = new Set(classes);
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
		hasClass: (c) => cls.has(c),
	};
}

function attach(parent, children) {
	parent.childNodes = children;
	const els = children.filter((c) => c.nodeType === 1);
	for (let i = 0; i < els.length; i++) {
		els[i].parentNode = parent;
		els[i].parentElement = parent;
		els[i].previousElementSibling = i > 0 ? els[i - 1] : null;
		els[i].nextElementSibling = i + 1 < els.length ? els[i + 1] : null;
	}
	return parent;
}

test('SelectorEngine evaluates structural pseudo-classes (:first/:last/:nth/:only/:empty)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const items = [
		makeEl('li', 'i1', ['a']),
		makeEl('li', 'i2', ['b']),
		makeEl('li', 'i3', ['a']),
		makeEl('li', 'i4', ['b']),
	];
	attach(makeEl('ul'), items);

	assert.deepEqual(
		items
			.filter((el) => matchesSelector(el, ':first-child'))
			.map((el) => el.id),
		['i1'],
	);
	assert.deepEqual(
		items.filter((el) => matchesSelector(el, ':last-child')).map((el) => el.id),
		['i4'],
	);
	assert.deepEqual(
		items
			.filter((el) => matchesSelector(el, ':nth-child(odd)'))
			.map((el) => el.id),
		['i1', 'i3'],
	);
	assert.deepEqual(
		items
			.filter((el) => matchesSelector(el, ':nth-child(even)'))
			.map((el) => el.id),
		['i2', 'i4'],
	);
	assert.deepEqual(
		items
			.filter((el) => matchesSelector(el, ':nth-child(2n+1)'))
			.map((el) => el.id),
		['i1', 'i3'],
	);
	assert.equal(matchesSelector(items[0], ':only-child'), false);

	const solo = makeEl('p', 'solo');
	attach(makeEl('div'), [solo]);
	assert.equal(matchesSelector(solo, ':only-child'), true);
	assert.equal(matchesSelector(solo, ':empty'), true);
	solo.childNodes = [{ nodeType: 3, data: 'text' }];
	assert.equal(matchesSelector(solo, ':empty'), false);
});

test('SelectorEngine evaluates functional pseudo-classes (:not/:is/:where/:has)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const badge = makeEl('span', 'badge', ['new']);
	const card = attach(makeEl('article', 'card', ['featured']), [
		makeEl('h2', 'title'),
		badge,
	]);
	const plain = attach(makeEl('article', 'plain'), [makeEl('p', 'body')]);

	assert.equal(matchesSelector(card, ':not(.plain, .hidden)'), true);
	assert.equal(matchesSelector(card, ':not(.featured)'), false);
	assert.equal(matchesSelector(card, ':is(section, article.featured)'), true);
	assert.equal(matchesSelector(plain, ':is(section, article.featured)'), false);
	assert.equal(matchesSelector(card, ':where(div, article)'), true);
	assert.equal(matchesSelector(card, ':where(div, span)'), false);
	assert.equal(matchesSelector(card, ':has(> span.new)'), true);
	assert.equal(matchesSelector(plain, ':has(> span.new)'), false);
	assert.equal(matchesSelector(plain, ':not(:has(span))'), true);
});
