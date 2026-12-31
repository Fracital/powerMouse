import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('template keeps parsed markup in content fragment and clones cleanly', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const tpl = doc.createElement('template');
	tpl.innerHTML = '<p>hi</p>';

	assert.equal(tpl.childNodes.length, 0);
	assert.equal(tpl.content.childNodes.length, 1);
	assert.equal(tpl.innerHTML, '<p>hi</p>');

	const shallow = tpl.cloneNode(false);
	assert.equal(shallow.childNodes.length, 0);
	assert.equal(shallow.content.childNodes.length, 0);

	const deep = tpl.cloneNode(true);
	assert.equal(deep.childNodes.length, 0);
	assert.equal(deep.content.childNodes.length, 1);
	assert.equal(deep.innerHTML, '<p>hi</p>');
});

test('element mutation helpers support prepend, append, before, after, replaceWith, remove, and outerHTML', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const wrap = doc.createElement('div');
	const mid = doc.createElement('span');
	mid.textContent = 'mid';
	wrap.appendChild(mid);

	const first = doc.createElement('b');
	first.textContent = 'first';
	const last = doc.createElement('i');
	last.textContent = 'last';
	wrap.prepend(first);
	wrap.append(last);
	assert.deepEqual(
		wrap.children.map((c) => c.tagName),
		['B', 'SPAN', 'I'],
	);

	// Self-referencing before() must not drop the node.
	mid.before(mid);
	assert.deepEqual(
		wrap.children.map((c) => c.tagName),
		['B', 'SPAN', 'I'],
	);

	const beforeNode = doc.createElement('u');
	const afterNode = doc.createElement('s');
	mid.before(beforeNode);
	mid.after(afterNode);
	assert.deepEqual(
		wrap.children.map((c) => c.tagName),
		['B', 'U', 'SPAN', 'S', 'I'],
	);

	const rep = doc.createElement('em');
	rep.textContent = 'rep';
	mid.replaceWith(rep);
	assert.deepEqual(
		wrap.children.map((c) => c.tagName),
		['B', 'U', 'EM', 'S', 'I'],
	);

	beforeNode.remove();
	afterNode.remove();
	assert.deepEqual(
		wrap.children.map((c) => c.tagName),
		['B', 'EM', 'I'],
	);

	assert.equal(rep.outerHTML, '<em>rep</em>');
	rep.outerHTML = '<strong id="swapped">ok</strong>';
	assert.equal(wrap.children[1].tagName, 'STRONG');
	assert.equal(wrap.children[1].getAttribute('id'), 'swapped');
	assert.equal(wrap.children[1].textContent, 'ok');
});
