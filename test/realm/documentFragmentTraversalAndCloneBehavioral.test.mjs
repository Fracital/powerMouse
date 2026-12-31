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

describe('src/vdom/VirtualDOM.ts VirtualDocumentFragment traversal, query, textContent, and clone behavioral', () => {
	test('fragment getters skip non-elements, querySelector works, and cloneNode handles shallow/deep', () => {
		const doc = new VirtualDocument();
		const frag = doc.createDocumentFragment();

		assert.equal(frag.childElementCount, 0);
		assert.equal(frag.firstElementChild, null);
		assert.equal(frag.lastElementChild, null);
		assert.deepEqual(frag.children, []);
		assert.equal(frag.textContent, '');

		const t1 = doc.createTextNode('lead-');
		const a = doc.createElement('a');
		a.className = 'link';
		a.textContent = 'one';
		const c1 = doc.createComment('ignored');
		const b = doc.createElement('b');
		b.className = 'link';
		b.textContent = 'two';
		frag.append(t1, a, c1, b);

		assert.equal(frag.childElementCount, 2);
		assert.equal(frag.firstElementChild, a);
		assert.equal(frag.lastElementChild, b);
		assert.deepEqual(frag.children, [a, b]);
		assert.equal(frag.querySelector('.link'), a);
		assert.deepEqual(frag.querySelectorAll('.link'), [a, b]);
		assert.equal(frag.textContent, 'lead-onetwo');

		const shallow = frag.cloneNode(false);
		assert.equal(shallow.nodeType, 11);
		assert.equal(shallow.childNodes.length, 0);

		const deep = frag.cloneNode(true);
		assert.equal(deep.childNodes.length, 4);
		assert.equal(deep.textContent, 'lead-onetwo');
		assert.notEqual(deep.firstElementChild, a);

		frag.textContent = 'replaced';
		assert.equal(frag.childNodes.length, 1);
		assert.equal(frag.childElementCount, 0);
		assert.equal(frag.textContent, 'replaced');
	});
});
