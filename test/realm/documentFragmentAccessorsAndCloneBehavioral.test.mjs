import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualDocumentFragment accessors and cloneNode behavioral', () => {
	test('exposes element child accessors, queries, textContent, and shallow/deep cloneNode', () => {
		const doc = new VirtualDocument();
		const frag = doc.createDocumentFragment();
		assert.equal(frag.nodeType, 11);
		assert.equal(frag.nodeName, '#document-fragment');
		assert.equal(frag.childElementCount, 0);
		assert.equal(frag.firstElementChild, null);
		assert.equal(frag.lastElementChild, null);

		const text = doc.createTextNode('head ');
		const a = doc.createElement('span');
		a.className = 'hit';
		a.textContent = 'one';
		const comment = doc.createComment('mid');
		const b = doc.createElement('em');
		b.className = 'hit';
		b.textContent = 'two';

		frag.appendChild(text);
		frag.appendChild(a);
		frag.appendChild(comment);
		frag.appendChild(b);

		assert.equal(frag.childElementCount, 2);
		assert.equal(frag.firstElementChild, a);
		assert.equal(frag.lastElementChild, b);
		assert.deepEqual(frag.children, [a, b]);
		assert.equal(frag.querySelector('em.hit'), b);
		assert.equal(frag.querySelectorAll('.hit').length, 2);
		assert.equal(frag.textContent, 'head onetwo');

		const shallow = frag.cloneNode(false);
		assert.equal(shallow.childNodes.length, 0);

		const deep = frag.cloneNode(true);
		assert.equal(deep.childNodes.length, 4);
		assert.equal(deep.childElementCount, 2);
		assert.notEqual(deep.firstElementChild, a);
		assert.equal(deep.textContent, 'head onetwo');

		frag.textContent = 'replaced';
		assert.equal(frag.childNodes.length, 1);
		assert.equal(frag.childElementCount, 0);
		assert.equal(frag.textContent, 'replaced');
	});
});
