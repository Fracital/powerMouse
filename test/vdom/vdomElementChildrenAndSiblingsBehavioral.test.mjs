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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts element child and sibling navigation', () => {
	test('element child/sibling pointers skip text and comment nodes', () => {
		const { doc, body } = makeDoc();
		const parent = doc.createElement('div');
		const leadText = doc.createTextNode('lead');
		const first = doc.createElement('span');
		const midComment = doc.createComment('mid');
		const second = doc.createElement('em');
		const trailText = doc.createTextNode('trail');

		parent.appendChild(leadText);
		parent.appendChild(first);
		parent.appendChild(midComment);
		parent.appendChild(second);
		parent.appendChild(trailText);
		body.appendChild(parent);

		assert.equal(parent.childNodes.length, 5);
		assert.equal(parent.childElementCount, 2);
		assert.equal(parent.firstElementChild, first);
		assert.equal(parent.lastElementChild, second);
		assert.equal(first.previousElementSibling, null);
		assert.equal(first.nextElementSibling, second);
		assert.equal(second.previousElementSibling, first);
		assert.equal(second.nextElementSibling, null);
		assert.equal(parent.children.length, 2);
		assert.equal(parent.children[0], first);
		assert.equal(parent.children[1], second);
	});

	test('children and element pointers stay consistent across insertBefore and removeChild', () => {
		const { doc, body } = makeDoc();
		const parent = doc.createElement('ul');
		const a = doc.createElement('li');
		const b = doc.createElement('li');
		const c = doc.createElement('li');
		parent.appendChild(a);
		parent.appendChild(c);
		body.appendChild(parent);

		assert.equal(parent.childElementCount, 2);
		assert.equal(a.nextElementSibling, c);

		parent.insertBefore(b, c);
		assert.equal(parent.childElementCount, 3);
		assert.equal(a.nextElementSibling, b);
		assert.equal(b.previousElementSibling, a);
		assert.equal(b.nextElementSibling, c);
		assert.equal(c.previousElementSibling, b);
		assert.equal(parent.children.length, 3);

		parent.removeChild(b);
		assert.equal(parent.childElementCount, 2);
		assert.equal(a.nextElementSibling, c);
		assert.equal(c.previousElementSibling, a);
		assert.equal(parent.children.length, 2);

		parent.removeChild(a);
		parent.removeChild(c);
		assert.equal(parent.childElementCount, 0);
		assert.equal(parent.firstElementChild, null);
		assert.equal(parent.lastElementChild, null);
		assert.equal(parent.children.length, 0);
	});
});
