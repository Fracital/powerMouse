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

describe('src/vdom/VirtualDOM.ts static queries, DocumentFragment, and Range', () => {
	test('querySelectorAll stays static while getElementsByTagName and getElementsByClassName stay live', () => {
		const { doc, body } = makeDoc();
		const first = doc.createElement('p');
		first.setAttribute('class', 'note');
		body.appendChild(first);

		const staticNodes = body.querySelectorAll('p.note');
		const liveTags = body.getElementsByTagName('p');
		const liveClasses = body.getElementsByClassName('note');

		assert.equal(staticNodes.length, 1);
		assert.equal(liveTags.length, 1);
		assert.equal(liveClasses.length, 1);
		assert.equal(body.querySelector('p.note'), first);

		const second = doc.createElement('p');
		second.setAttribute('class', 'note');
		body.appendChild(second);

		assert.equal(staticNodes.length, 1);
		assert.equal(liveTags.length, 2);
		assert.equal(liveClasses.length, 2);

		body.removeChild(first);
		assert.equal(staticNodes.length, 1);
		assert.equal(staticNodes[0], first);
		assert.equal(liveTags.length, 1);
		assert.equal(liveTags[0], second);
		assert.equal(liveClasses.length, 1);
		assert.equal(body.querySelector('p.note'), second);
	});

	test('DocumentFragment empties on append and triggers live HTMLCollection updates', () => {
		const { doc, body } = makeDoc();
		const liveItems = body.getElementsByClassName('item');
		const frag = doc.createDocumentFragment();

		const a = doc.createElement('div');
		a.setAttribute('class', 'item');
		const b = doc.createElement('div');
		b.setAttribute('class', 'item');
		frag.appendChild(a);
		frag.appendChild(b);

		assert.equal(frag.childNodes.length, 2);
		assert.equal(liveItems.length, 0);

		body.appendChild(frag);
		assert.equal(frag.childNodes.length, 0);
		assert.equal(liveItems.length, 2);
		assert.deepEqual([...liveItems], [a, b]);
	});

	test('VirtualRange tracks text and element boundaries across DOM edits', () => {
		const { doc, body } = makeDoc();
		const p = doc.createElement('p');
		const t = doc.createTextNode('hello world');
		p.appendChild(t);
		body.appendChild(p);

		const range = new VirtualRange(doc);
		range.setStart(t, 0);
		range.setEnd(t, 5);
		assert.equal(range.toString(), 'hello');
		assert.equal(range.collapsed, false);

		range.setStart(t, 6);
		range.setEnd(t, 11);
		assert.equal(range.toString(), 'world');

		range.selectNodeContents(p);
		assert.equal(range.startContainer, p);
		assert.equal(range.startOffset, 0);
		assert.equal(range.endContainer, p);
		assert.equal(range.endOffset, 1);
		assert.equal(range.toString(), 'hello world');

		const extra = doc.createElement('span');
		extra.appendChild(doc.createTextNode('!'));
		p.appendChild(extra);
		range.selectNodeContents(p);
		assert.equal(range.endOffset, 2);
		assert.equal(range.toString(), 'hello world!');
	});
});
