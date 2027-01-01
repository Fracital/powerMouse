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

describe('src/vdom/VirtualDOM.ts ParentNode and ChildNode mutation helpers', () => {
	test('prepend, append, and replaceChildren handle mixed strings and elements', () => {
		const { doc, body } = makeDoc();
		const box = doc.createElement('div');
		const mid = doc.createElement('span');
		mid.textContent = 'mid';
		box.appendChild(mid);
		body.appendChild(box);

		box.prepend('start-', doc.createElement('b'));
		assert.equal(box.childNodes.length, 3);
		assert.equal(box.childNodes[0].textContent, 'start-');
		assert.equal(box.childNodes[1].tagName, 'B');
		assert.equal(box.childNodes[2], mid);

		box.append(doc.createElement('i'), '-end');
		assert.equal(box.childNodes.length, 5);
		assert.equal(box.childNodes[3].tagName, 'I');
		assert.equal(box.childNodes[4].textContent, '-end');

		const fresh = doc.createElement('p');
		fresh.textContent = 'only';
		box.replaceChildren('pre-', fresh);
		assert.equal(box.childNodes.length, 2);
		assert.equal(box.childNodes[0].textContent, 'pre-');
		assert.equal(box.childNodes[1], fresh);
		assert.equal(mid.parentNode, null);

		box.replaceChildren();
		assert.equal(box.childNodes.length, 0);
	});

	test('before, after, replaceWith, and remove mutate siblings in place', () => {
		const { doc, body } = makeDoc();
		const list = doc.createElement('div');
		const target = doc.createElement('span');
		list.appendChild(target);
		body.appendChild(list);

		const left = doc.createElement('em');
		const right = doc.createElement('strong');
		target.before('L-', left);
		target.after(right, '-R');

		assert.equal(list.childNodes.length, 5);
		assert.equal(list.childNodes[0].textContent, 'L-');
		assert.equal(list.childNodes[1], left);
		assert.equal(list.childNodes[2], target);
		assert.equal(list.childNodes[3], right);
		assert.equal(list.childNodes[4].textContent, '-R');

		const repl = doc.createElement('u');
		target.replaceWith(repl, '!');
		assert.equal(list.childNodes.length, 6);
		assert.equal(target.parentNode, null);
		assert.equal(list.childNodes[2], repl);
		assert.equal(list.childNodes[3].textContent, '!');

		repl.remove();
		assert.equal(repl.parentNode, null);
		assert.equal(list.childNodes.length, 5);
		// Calling remove() again on a detached node is a safe no-op.
		repl.remove();
		assert.equal(list.childNodes.length, 5);
	});
});
