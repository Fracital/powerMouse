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

function makeEl(tag, attrs = {}) {
	const map = new Map(Object.entries(attrs));
	return {
		nodeType: 1,
		localName: tag,
		tagName: tag.toUpperCase(),
		id: attrs.id ?? '',
		parentNode: null,
		parentElement: null,
		previousElementSibling: null,
		nextElementSibling: null,
		childNodes: [],
		hasAttribute: (n) => map.has(n),
		getAttribute: (n) => (map.has(n) ? map.get(n) : null),
		hasClass: () => false,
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

test('SelectorEngine evaluates all attribute operators with i and s flags', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const el = makeEl('a', {
		href: 'https://Example.COM/Docs/Guide.html',
		rel: 'noopener External',
		lang: 'en-US',
	});

	assert.equal(matchesSelector(el, '[href]'), true);
	assert.equal(matchesSelector(el, '[title]'), false);
	assert.equal(
		matchesSelector(el, '[href="https://Example.COM/Docs/Guide.html"]'),
		true,
	);
	assert.equal(
		matchesSelector(el, '[href="https://example.com/docs/guide.html" i]'),
		true,
	);
	assert.equal(
		matchesSelector(el, '[href="https://example.com/docs/guide.html" s]'),
		false,
	);
	assert.equal(matchesSelector(el, '[rel~="noopener"]'), true);
	assert.equal(matchesSelector(el, '[rel~="external" i]'), true);
	assert.equal(matchesSelector(el, '[rel~="external" s]'), false);
	assert.equal(matchesSelector(el, '[lang|="en"]'), true);
	assert.equal(matchesSelector(el, '[lang|="EN" i]'), true);
	assert.equal(matchesSelector(el, '[lang|="fr"]'), false);
	assert.equal(matchesSelector(el, '[href^="https://Example"]'), true);
	assert.equal(matchesSelector(el, '[href^="https://example" i]'), true);
	assert.equal(matchesSelector(el, '[href$=".html"]'), true);
	assert.equal(matchesSelector(el, '[href$=".HTML" i]'), true);
	assert.equal(matchesSelector(el, '[href*="/Docs/"]'), true);
	assert.equal(matchesSelector(el, '[href*="/docs/" i]'), true);
	assert.equal(matchesSelector(el, '[href*="/docs/" s]'), false);
});

test('SelectorEngine evaluates descendant, child, next-sibling, and subsequent-sibling combinators', async () => {
	const { matchesSelector } = await loadSelectorEngine();
	const heading = makeEl('h1', { id: 'h' });
	const p1 = makeEl('p', { id: 'p1' });
	const span = makeEl('span', { id: 'sp' });
	const p2 = makeEl('p', { id: 'p2' });
	const box = attach(makeEl('div', { id: 'box' }), [span]);
	const root = attach(makeEl('main', { id: 'root' }), [heading, p1, box, p2]);

	assert.equal(matchesSelector(span, 'main span'), true);
	assert.equal(matchesSelector(span, 'main > span'), false);
	assert.equal(matchesSelector(span, 'div > span'), true);
	assert.equal(matchesSelector(p1, 'h1 + p'), true);
	assert.equal(matchesSelector(p2, 'h1 + p'), false);
	assert.equal(matchesSelector(p2, 'h1 ~ p'), true);
	assert.equal(matchesSelector(p1, 'main > h1 + p'), true);
	assert.equal(matchesSelector(span, 'main > div > span'), true);
	assert.equal(matchesSelector(root, 'main span'), false);
});
