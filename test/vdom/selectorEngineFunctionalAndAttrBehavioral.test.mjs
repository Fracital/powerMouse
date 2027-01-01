import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('SelectorEngine matches :is, :where, :not, :has, :nth-child, and :nth-of-type', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const list = doc.createElement('div');
	list.setAttribute('class', 'list');

	const p1 = doc.createElement('p');
	p1.setAttribute('id', 'p1');
	const span = doc.createElement('span');
	span.setAttribute('class', 'badge hot');
	const p2 = doc.createElement('p');
	p2.setAttribute('id', 'p2');
	p2.setAttribute('class', 'skip');
	const p3 = doc.createElement('p');
	p3.setAttribute('id', 'p3');
	const em = doc.createElement('em');
	p3.appendChild(em);

	list.appendChild(p1);
	list.appendChild(span);
	list.appendChild(p2);
	list.appendChild(p3);
	body.appendChild(list);
	html.appendChild(body);
	doc.appendChild(html);

	assert.deepEqual(
		list.querySelectorAll(':is(span, #p3)').map((e) => e.localName),
		['span', 'p'],
	);
	assert.deepEqual(
		list.querySelectorAll(':where(p).skip').map((e) => e.id),
		['p2'],
	);
	assert.deepEqual(
		list.querySelectorAll('p:not(.skip)').map((e) => e.id),
		['p1', 'p3'],
	);
	assert.deepEqual(
		list.querySelectorAll('p:has(em)').map((e) => e.id),
		['p3'],
	);
	assert.deepEqual(
		list.querySelectorAll('.list > :nth-child(2n+1)').map((e) => e.id),
		['p1', 'p2'],
	);
	assert.equal(list.querySelector('p:nth-of-type(2)'), p2);
});

test('SelectorEngine matches attribute operators, case-insensitive flag, and combinators', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const root = doc.createElement('section');

	const a = doc.createElement('a');
	a.setAttribute('href', 'https://Example.COM/docs/guide.pdf');
	a.setAttribute('lang', 'en-US');
	a.setAttribute('data-tags', 'alpha beta gamma');

	const b = doc.createElement('div');
	b.setAttribute('id', 'adj');
	const c = doc.createElement('div');
	c.setAttribute('id', 'gen');

	root.appendChild(a);
	root.appendChild(b);
	root.appendChild(c);

	assert.equal(root.querySelector('a[href^="https://"]'), a);
	assert.equal(root.querySelector('a[href$=".pdf"]'), a);
	assert.equal(root.querySelector('a[href*="example.com" i]'), a);
	assert.equal(root.querySelector('a[data-tags~="beta"]'), a);
	assert.equal(root.querySelector('a[lang|="en"]'), a);
	assert.equal(root.querySelector('a + div'), b);
	assert.deepEqual(
		root.querySelectorAll('a ~ div').map((e) => e.id),
		['adj', 'gen'],
	);
	assert.equal(root.querySelector('section > div'), b);
});
