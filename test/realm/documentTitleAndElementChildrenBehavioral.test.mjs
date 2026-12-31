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

describe('src/vdom/VirtualDOM.ts VirtualDocument title, head/body, and element children behavioral', () => {
	test('manages head, body, title creation/trimming, element child accessors, and no-op textContent', () => {
		const doc = new VirtualDocument();
		assert.equal(doc.head, null);
		assert.equal(doc.body, null);
		assert.equal(doc.title, '');
		assert.equal(doc.firstElementChild, null);
		assert.equal(doc.lastElementChild, null);
		assert.equal(doc.childElementCount, 0);

		// Setting title without <head> is a no-op.
		doc.title = 'Ignored';
		assert.equal(doc.title, '');

		const comment = doc.createComment('top');
		const html = doc.createElement('html');
		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.appendChild(head);
		html.appendChild(body);
		doc.appendChild(comment);
		doc.appendChild(html);

		assert.equal(doc.head, head);
		assert.equal(doc.body, body);
		assert.equal(doc.firstElementChild, html);
		assert.equal(doc.lastElementChild, html);
		assert.equal(doc.childElementCount, 1);

		// Setting title creates <title> under <head> and getter trims whitespace.
		doc.title = '  Hello World  ';
		const titleEl = doc.querySelector('title');
		assert.ok(titleEl);
		assert.equal(titleEl.parentNode, head);
		assert.equal(doc.title, 'Hello World');

		// Setting title again reuses the existing <title> element.
		doc.title = 'Updated';
		assert.equal(doc.querySelectorAll('title').length, 1);
		assert.equal(doc.title, 'Updated');

		// Document textContent is always empty string and setter is a no-op.
		doc.textContent = 'nope';
		assert.equal(doc.textContent, '');
		assert.equal(doc.documentElement, html);
	});
});
