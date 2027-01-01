import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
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

const { VirtualDocument } = await loadVdom();

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, html, body };
}

function ids(root, selector) {
	return Array.from(root.querySelectorAll(selector)).map((el) => el.id);
}

describe('SelectorEngine structural pseudo-classes, :has, and escaped IDs', () => {
	test(':root, :first-child, :last-child, *-of-type, and :nth-* match expected elements', () => {
		const { doc, html, body } = makeDoc();
		assert.deepEqual(Array.from(doc.querySelectorAll(':root')), [html]);
		assert.equal(html.matches(':root'), true);
		assert.equal(body.matches(':root'), false);

		body.innerHTML =
			'<section id="list">' +
			'<p id="p1"></p>' +
			'<span id="s1"></span>' +
			'<p id="p2"></p>' +
			'<p id="p3"></p>' +
			'<div id="d1"></div>' +
			'</section>';

		const list = body.querySelector('#list');
		assert.deepEqual(ids(list, ':first-child'), ['p1']);
		assert.deepEqual(ids(list, ':last-child'), ['d1']);
		assert.deepEqual(ids(list, ':only-of-type'), ['s1', 'd1']);
		assert.deepEqual(ids(list, ':first-of-type'), ['p1', 's1', 'd1']);
		assert.deepEqual(ids(list, ':last-of-type'), ['s1', 'p3', 'd1']);
		assert.deepEqual(ids(list, ':nth-child(2n+1)'), ['p1', 'p2', 'd1']);
		assert.deepEqual(ids(list, ':nth-last-child(2)'), ['p3']);
		assert.deepEqual(ids(list, 'p:nth-of-type(2)'), ['p2']);
		assert.deepEqual(ids(list, 'p:nth-last-of-type(2)'), ['p2']);
	});

	test(':empty handles comments vs whitespace text, :has supports > and +, and escaped ID matches', () => {
		const { doc, body } = makeDoc();

		const emptyEl = doc.createElement('div');
		emptyEl.id = 'e1';
		const commentOnly = doc.createElement('div');
		commentOnly.id = 'e2';
		commentOnly.appendChild(doc.createComment('ignored'));
		const wsOnly = doc.createElement('div');
		wsOnly.id = 'e3';
		wsOnly.appendChild(doc.createTextNode(' '));

		body.appendChild(emptyEl);
		body.appendChild(commentOnly);
		body.appendChild(wsOnly);
		assert.deepEqual(ids(body, 'div:empty'), ['e1', 'e2']);

		const wrap = doc.createElement('section');
		wrap.innerHTML =
			'<div id="h1"><em>direct</em></div>' +
			'<div id="h2"><span><em>nested</em></span></div>' +
			'<b id="h3"></b><em id="e-sib">sib</em>' +
			'<div id="a:b">escaped</div>';
		body.appendChild(wrap);

		assert.deepEqual(ids(wrap, 'div:has(> em)'), ['h1']);
		assert.deepEqual(ids(wrap, 'b:has(+ em)'), ['h3']);
		assert.equal(wrap.querySelector('#a\\:b')?.textContent, 'escaped');
		assert.equal(wrap.querySelector('#a\\:b')?.id, 'a:b');
	});
});
