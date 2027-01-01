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

describe('src/vdom/VirtualDOM.ts VirtualDocument factories and properties', () => {
	test('exposes documentElement, head, body, and title getters/setters', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.appendChild(head);
		html.appendChild(body);
		doc.appendChild(html);

		assert.equal(doc.documentElement, html);
		assert.equal(doc.head, head);
		assert.equal(doc.body, body);
		assert.equal(doc.title, '');

		doc.title = 'Demo Title';
		assert.equal(doc.title, 'Demo Title');
		const titleEl = head.querySelector('title');
		assert.ok(titleEl);
		assert.equal(titleEl.textContent, 'Demo Title');

		doc.title = 'Updated';
		assert.equal(doc.title, 'Updated');
		assert.equal(head.querySelectorAll('title').length, 1);
	});

	test('createTextNode, createComment, createDocumentFragment, and createRange work cleanly', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const text = doc.createTextNode('hello');
		const comment = doc.createComment('note');
		const frag = doc.createDocumentFragment();
		frag.appendChild(text);
		frag.appendChild(comment);
		assert.equal(frag.nodeType, 11);
		assert.equal(text.nodeType, 3);
		assert.equal(comment.nodeType, 8);
		assert.equal(frag.childNodes.length, 2);

		body.appendChild(frag);
		assert.equal(frag.childNodes.length, 0);
		assert.equal(body.childNodes.length, 2);
		assert.equal(comment.data, 'note');

		if (typeof doc.createRange === 'function') {
			const range = doc.createRange();
			range.setStart(text, 0);
			range.setEnd(text, 5);
			assert.equal(range.toString(), 'hello');
		}
	});

	test('importNode and adoptNode move/clone nodes across documents', () => {
		const docA = new VirtualDocument('https://a.example/');
		const docB = new VirtualDocument('https://b.example/');
		const el = docA.createElement('div');
		el.setAttribute('data-src', 'a');
		el.appendChild(docA.createTextNode('payload'));
		docA.appendChild(el);

		if (typeof docB.importNode === 'function') {
			const imported = docB.importNode(el, true);
			assert.notEqual(imported, el);
			assert.equal(imported.ownerDocument, docB);
			assert.equal(imported.getAttribute('data-src'), 'a');
			assert.equal(imported.textContent, 'payload');
			assert.equal(el.ownerDocument, docA);
		}

		if (typeof docB.adoptNode === 'function') {
			const adopted = docB.adoptNode(el);
			assert.equal(adopted, el);
			assert.equal(el.ownerDocument, docB);
			assert.equal(el.parentNode, null);
		}
	});
});
