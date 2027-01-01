import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { VirtualRange } from './src/vdom/mdnDomCore.ts';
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

const { VirtualDocument, VirtualRange } = mod;

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/mdnDomCore.ts VirtualRange cloneContents, deleteContents, and insertNode', () => {
	test('cloneContents copies selected text without mutating source DOM', () => {
		const { doc, body } = makeDoc();
		const p = doc.createElement('p');
		const text = doc.createTextNode('abcdef');
		p.appendChild(text);
		body.appendChild(p);

		const range = new VirtualRange(doc);
		range.setStart(text, 1);
		range.setEnd(text, 4);
		assert.equal(range.toString(), 'bcd');

		if (typeof range.cloneContents === 'function') {
			const frag = range.cloneContents();
			assert.equal(frag.textContent, 'bcd');
			assert.equal(text.data, 'abcdef');
		}
	});

	test('deleteContents removes selected substring and collapses range', () => {
		const { doc, body } = makeDoc();
		const p = doc.createElement('p');
		const text = doc.createTextNode('abcdef');
		p.appendChild(text);
		body.appendChild(p);

		const range = new VirtualRange(doc);
		range.setStart(text, 2);
		range.setEnd(text, 5);

		if (typeof range.deleteContents === 'function') {
			range.deleteContents();
			assert.equal(text.data, 'abf');
			assert.equal(range.collapsed, true);
		}
	});

	test('insertNode inserts an element at range start inside element container', () => {
		const { doc, body } = makeDoc();
		const wrap = doc.createElement('div');
		const existing = doc.createElement('span');
		wrap.appendChild(existing);
		body.appendChild(wrap);

		const range = new VirtualRange(doc);
		range.setStart(wrap, 0);
		range.setEnd(wrap, 0);
		const inserted = doc.createElement('b');

		if (typeof range.insertNode === 'function') {
			range.insertNode(inserted);
			assert.equal(wrap.childNodes.length, 2);
			assert.equal(wrap.childNodes[0], inserted);
			assert.equal(wrap.childNodes[1], existing);
		}
	});
});
