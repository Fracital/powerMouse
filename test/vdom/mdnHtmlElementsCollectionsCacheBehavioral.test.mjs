import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts cached select.options and form.elements behavioral', () => {
	test('caches connected select.options and invalidates on append/remove and optgroup changes', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const select = createHtmlElementForTag(doc, 'select');
		body.appendChild(select);
		const o1 = createHtmlElementForTag(doc, 'option');
		o1.setAttribute('value', 'one');
		select.appendChild(o1);
		assert.equal(select.length, 1);
		assert.equal(select.value, 'one');
		assert.equal(select.selectedIndex, 0);

		// Mutating returned options array must not corrupt internal cache.
		const copy = select.options;
		copy.pop();
		assert.equal(select.length, 1);

		const group = doc.createElement('optgroup');
		const o2 = createHtmlElementForTag(doc, 'option');
		o2.setAttribute('value', 'two');
		group.appendChild(o2);
		select.appendChild(group);
		assert.equal(select.length, 2);

		const o3 = createHtmlElementForTag(doc, 'option');
		o3.setAttribute('value', 'three');
		group.appendChild(o3);
		assert.equal(select.length, 3);

		group.removeChild(o2);
		assert.equal(select.length, 2);
	});

	test('caches connected form.elements and invalidates on control add/remove', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const form = createHtmlElementForTag(doc, 'form');
		body.appendChild(form);
		const i1 = createHtmlElementForTag(doc, 'input');
		form.appendChild(i1);
		assert.equal(form.elements.length, 1);
		assert.equal(form.length, 1);

		const i2 = createHtmlElementForTag(doc, 'input');
		form.appendChild(i2);
		assert.equal(form.elements.length, 2);

		form.removeChild(i1);
		assert.equal(form.elements.length, 1);
	});
});
