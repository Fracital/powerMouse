import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('serializeNode and serializeChildren use ConsString concat with byte-exact output', async () => {
	const src = readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	assert.match(src, /function serializeNodeTo\(node: VirtualNode\): string \{/);
	assert.doesNotMatch(
		src,
		/serializeNodeTo\(node: VirtualNode, parts: string\[\]\)/,
	);

	const { parseHTMLDocument, serializeNode, serializeChildren } =
		await loadVirtualDOM();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body></body></html>',
		'https://example.test/',
	);

	// Void element, escaped attributes, escaped text, raw script/style closing tags, comments, template content.
	const container = doc.createElement('div');
	container.setAttribute('id', 'root');
	container.setAttribute('data-q', 'a & "b" <c> >d');

	const br = doc.createElement('br');
	br.setAttribute('class', 'sep');
	container.appendChild(br);

	const p = doc.createElement('p');
	p.textContent = 'hello & <world> "ok" \'fine\'';
	container.appendChild(p);

	const comment = doc.createComment('keep --!> safe --> end');
	container.appendChild(comment);

	const script = doc.createElement('script');
	script.textContent = 'const s = "</script></SCRIPT>";';
	container.appendChild(script);

	const style = doc.createElement('style');
	style.textContent = '.a{content:"</style>"}';
	container.appendChild(style);

	const tpl = doc.createElement('template');
	const tplSpan = doc.createElement('span');
	tplSpan.textContent = 'inside-template';
	tpl.content.appendChild(tplSpan);
	container.appendChild(tpl);

	const expectedInner =
		'<br class="sep">' +
		'<p>hello &amp; &lt;world&gt; "ok" \'fine\'</p>' +
		'<!--keep --&gt; safe --&gt; end-->' +
		'<script>const s = "<\\/script><\\/script>";</script>' +
		'<style>.a{content:"<\\/style>"}</style>' +
		'<template><span>inside-template</span></template>';
	const expectedOuter =
		'<div id="root" data-q="a &amp; &quot;b&quot; &lt;c&gt; &gt;d">' +
		expectedInner +
		'</div>';

	assert.equal(serializeChildren(container), expectedInner);
	assert.equal(serializeNode(container), expectedOuter);
	assert.equal(container.innerHTML, expectedInner);
	assert.equal(container.outerHTML, expectedOuter);

	// DocumentFragment serialization hits the non-element fallback loop.
	const frag = doc.createDocumentFragment();
	const a = doc.createElement('i');
	a.textContent = 'one';
	const b = doc.createElement('b');
	b.textContent = 'two';
	frag.appendChild(a);
	frag.appendChild(b);
	assert.equal(serializeNode(frag), '<i>one</i><b>two</b>');
	assert.equal(serializeChildren(frag), '<i>one</i><b>two</b>');

	// Multi-card DOM roundtrip matches exact concatenation.
	const grid = doc.createElement('section');
	let expectedGrid = '';
	for (let i = 0; i < 40; i++) {
		const card = doc.createElement('article');
		card.setAttribute('data-id', String(i));
		const title = doc.createElement('h2');
		title.textContent = `Card ${i} & Item`;
		card.appendChild(title);
		grid.appendChild(card);
		expectedGrid += `<article data-id="${i}"><h2>Card ${i} &amp; Item</h2></article>`;
	}
	assert.equal(serializeChildren(grid), expectedGrid);
	assert.equal(serializeNode(grid), `<section>${expectedGrid}</section>`);
});
