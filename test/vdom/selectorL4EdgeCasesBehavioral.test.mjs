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

function makeEl(tag, attrs = {}, childNodes = []) {
	const map = new Map(Object.entries(attrs));
	const el = {
		nodeType: 1,
		localName: tag,
		tagName: tag.toUpperCase(),
		id: attrs.id ?? '',
		parentNode: null,
		parentElement: null,
		previousElementSibling: null,
		nextElementSibling: null,
		childNodes,
		hasAttribute: (n) => map.has(n),
		getAttribute: (n) => (map.has(n) ? map.get(n) : null),
		hasClass: () => false,
	};
	return el;
}

function attachChildren(parent, children) {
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

test('attribute operators handle empty values, i/s flags, ~=, and |= (E137)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const el = makeEl('div', {
		'data-val': 'Alpha Beta Gamma',
		'data-lang': 'en-US',
		'data-empty': '',
	});

	// Empty substring/prefix/suffix values never match per CSS Selectors L4.
	assert.equal(matchesSelector(el, '[data-val^=""]'), false);
	assert.equal(matchesSelector(el, '[data-val$=""]'), false);
	assert.equal(matchesSelector(el, '[data-val*=""]'), false);
	assert.equal(matchesSelector(el, '[data-empty^=""]'), false);
	assert.equal(matchesSelector(el, '[data-empty$=""]'), false);
	assert.equal(matchesSelector(el, '[data-empty*=""]'), false);

	// Case sensitivity flags (i and s).
	assert.equal(matchesSelector(el, '[data-val="alpha beta gamma" i]'), true);
	assert.equal(matchesSelector(el, '[data-val="alpha beta gamma" s]'), false);
	assert.equal(matchesSelector(el, '[data-val="Alpha Beta Gamma" s]'), true);

	// Word-list ~= and whitespace rejection.
	assert.equal(matchesSelector(el, '[data-val~="Beta"]'), true);
	assert.equal(matchesSelector(el, '[data-val~="beta" i]'), true);
	assert.equal(matchesSelector(el, '[data-val~="beta" s]'), false);
	assert.equal(matchesSelector(el, '[data-val~="Alpha Beta"]'), false);
	assert.equal(matchesSelector(el, '[data-val~=""]'), false);

	// Dash-separated |= operator.
	assert.equal(matchesSelector(el, '[data-lang|="en"]'), true);
	assert.equal(matchesSelector(el, '[data-lang|="EN" i]'), true);
	assert.equal(matchesSelector(el, '[data-lang|="EN" s]'), false);
	assert.equal(matchesSelector(el, '[data-lang|="en-US"]'), true);
	assert.equal(matchesSelector(el, '[data-lang|="e"]'), false);
});

test('structural pseudos :empty, :only-child, and :only-of-type match accurately (E137)', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const emptyComment = makeEl('div', {}, [{ nodeType: 8, data: 'note' }]);
	const emptyText = makeEl('div', {}, [{ nodeType: 3, data: '' }]);
	const spaceText = makeEl('div', {}, [{ nodeType: 3, data: ' ' }]);
	assert.equal(matchesSelector(emptyComment, ':empty'), true);
	assert.equal(matchesSelector(emptyText, ':empty'), true);
	assert.equal(matchesSelector(spaceText, ':empty'), false);

	const parent1 = attachChildren(makeEl('section'), [makeEl('p')]);
	const solo = parent1.childNodes[0];
	assert.equal(matchesSelector(solo, ':only-child'), true);
	assert.equal(matchesSelector(solo, ':only-of-type'), true);
	assert.equal(matchesSelector(solo, ':first-child'), true);
	assert.equal(matchesSelector(solo, ':last-child'), true);

	const parent2 = attachChildren(makeEl('section'), [
		makeEl('h1'),
		makeEl('p'),
		makeEl('span'),
		makeEl('span'),
	]);
	const [h1, p, s1, s2] = parent2.childNodes;
	assert.equal(matchesSelector(h1, ':only-child'), false);
	assert.equal(matchesSelector(h1, ':only-of-type'), true);
	assert.equal(matchesSelector(p, ':only-of-type'), true);
	assert.equal(matchesSelector(s1, ':first-of-type'), true);
	assert.equal(matchesSelector(s1, ':only-of-type'), false);
	assert.equal(matchesSelector(s2, ':last-of-type'), true);
	assert.equal(matchesSelector(s2, ':last-child'), true);
});
