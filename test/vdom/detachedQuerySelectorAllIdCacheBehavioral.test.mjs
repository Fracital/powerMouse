import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

test('detached querySelectorAll("#id") caches results and invalidates on id rename, restore, and DOM mutation', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = new VirtualDocument('https://example.com/');
	const root = doc.createElement('div');
	for (let i = 0; i < 60; i++) {
		const card = doc.createElement('article');
		const target = doc.createElement('span');
		target.id = `item-${i}`;
		card.appendChild(target);
		root.appendChild(card);
	}

	const first = root.querySelectorAll('#item-42');
	assert.equal(first.length, 1);
	assert.equal(first[0].id, 'item-42');

	// Cached hit returns a fresh copy (mutating returned array does not corrupt cache).
	first.pop();
	const cached = root.querySelectorAll('#item-42');
	assert.equal(cached.length, 1);
	const el = cached[0];

	// Invalidates via setAttribute("id", ...) rename -> 0, restore -> 1.
	el.setAttribute('id', 'renamed-42');
	assert.equal(root.querySelectorAll('#item-42').length, 0);
	assert.equal(root.querySelectorAll('#renamed-42').length, 1);

	el.id = 'item-42';
	assert.equal(root.querySelectorAll('#item-42').length, 1);
	assert.equal(root.querySelectorAll('#renamed-42').length, 0);

	// Invalidates on child removal and re-insertion.
	const parent = el.parentNode;
	parent.removeChild(el);
	assert.equal(root.querySelectorAll('#item-42').length, 0);
	parent.appendChild(el);
	assert.equal(root.querySelectorAll('#item-42').length, 1);

	// Does not break other _selectorResultCache readers on the same detached root.
	assert.equal(root.querySelectorAll('article > span#item-42').length, 1);
});

test('detached querySelector() simple selectors cache in _singleSelectorResultCache and invalidate on mutations', async () => {
	const { VirtualDocument } = await loadModule();
	const doc = new VirtualDocument('https://example.com/');
	const root = doc.createElement('div');
	for (let i = 0; i < 60; i++) {
		const card = doc.createElement('article');
		card.className = `card c-${i % 3}`;
		const target = doc.createElement('span');
		target.id = `s-${i}`;
		card.appendChild(target);
		root.appendChild(card);
	}

	assert.equal(root.querySelector('#s-42')?.id, 's-42');
	assert.equal(root.querySelector('#s-42')?.id, 's-42');
	assert.equal(root.querySelector('.c-2')?.tagName, 'ARTICLE');
	assert.equal(root.querySelector('article')?.tagName, 'ARTICLE');
	assert.equal(root.querySelector('#missing'), null);

	// ID rename -> null, restore -> match.
	const el = root.querySelector('#s-42');
	el.setAttribute('id', 's-42-new');
	assert.equal(root.querySelector('#s-42'), null);
	assert.equal(root.querySelector('#s-42-new'), el);
	el.id = 's-42';
	assert.equal(root.querySelector('#s-42'), el);

	// Class mutation invalidates cached .c-2 match.
	const firstC2 = root.querySelector('.c-2');
	firstC2.classList.remove('c-2');
	assert.notEqual(root.querySelector('.c-2'), firstC2);
});
