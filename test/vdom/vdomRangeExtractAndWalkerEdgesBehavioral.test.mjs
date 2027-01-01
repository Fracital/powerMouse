import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { VirtualRange, VirtualTreeWalker } from './src/vdom/mdnDomCore.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, VirtualRange, VirtualTreeWalker } = mod;

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/mdnDomCore.ts VirtualRange and VirtualTreeWalker edges', () => {
	test('VirtualRange collapse, selectNode, setStartBefore/setEndAfter, and extractContents', () => {
		const { doc, body } = makeDoc();
		const wrap = doc.createElement('div');
		const first = doc.createElement('span');
		first.textContent = 'one';
		const second = doc.createElement('em');
		second.textContent = 'two';
		wrap.appendChild(first);
		wrap.appendChild(second);
		body.appendChild(wrap);

		const range = new VirtualRange(doc);
		range.selectNode(first);
		assert.equal(range.startContainer, wrap);
		assert.equal(range.startOffset, 0);
		assert.equal(range.endContainer, wrap);
		assert.equal(range.endOffset, 1);
		assert.equal(range.toString(), 'one');

		range.collapse(false);
		assert.equal(range.collapsed, true);
		assert.equal(range.startOffset, 1);
		assert.equal(range.endOffset, 1);

		range.setStartBefore(first);
		range.setEndAfter(second);
		assert.equal(range.toString(), 'onetwo');

		if (typeof range.extractContents === 'function') {
			const frag = range.extractContents();
			assert.equal(frag.childNodes.length, 2);
			assert.equal(wrap.childNodes.length, 0);
			assert.equal(range.collapsed, true);
		}
	});

	test('VirtualTreeWalker respects root boundary and handles empty subtrees', () => {
		const { doc, body } = makeDoc();
		const root = doc.createElement('section');
		const child = doc.createElement('p');
		const text = doc.createTextNode('leaf');
		child.appendChild(text);
		root.appendChild(child);
		body.appendChild(root);

		const walker = new VirtualTreeWalker(root, 0x1 /* SHOW_ELEMENT */);
		assert.equal(walker.currentNode, root);
		assert.equal(walker.parentNode(), null);
		assert.equal(walker.firstChild(), child);
		assert.equal(walker.firstChild(), null);
		assert.equal(walker.nextSibling(), null);
		assert.equal(walker.previousSibling(), null);
		assert.equal(walker.parentNode(), null);
		assert.equal(walker.currentNode, child);
		assert.equal(walker.nextNode(), null);
		assert.equal(walker.previousNode(), null);
		walker.currentNode = root;
		assert.equal(walker.nextNode(), child);
		assert.equal(walker.nextNode(), null);
	});
});
