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

describe('src/vdom/VirtualDOM.ts VirtualElement form association, requestSubmit, and style setter behavioral', () => {
	test('collects descendant and form-id-associated controls while excluding input[type=image]', () => {
		const doc = new VirtualDocument();
		const form = doc.createElement('form');
		form.id = 'f1';
		const text = doc.createElement('input');
		text.name = 'a';
		const img = doc.createElement('input');
		img.setAttribute('type', 'image');
		const outside = doc.createElement('button');
		outside.setAttribute('form', 'f1');

		form.appendChild(text);
		form.appendChild(img);
		doc.appendChild(form);
		doc.appendChild(outside);

		assert.equal(text.form, form);
		assert.equal(outside.form, form);
		assert.deepEqual(Array.from(form.elements), [text, outside]);

		let seenSubmitter = undefined;
		form.addEventListener('submit', (ev) => {
			seenSubmitter = ev.submitter;
			ev.preventDefault();
		});
		form.requestSubmit(outside);
		assert.equal(seenSubmitter, outside);

		// requestSubmit is a no-op on non-form elements.
		let nonFormSubmits = 0;
		outside.addEventListener('submit', () => {
			nonFormSubmits += 1;
		});
		outside.requestSubmit(null);
		assert.equal(nonFormSubmits, 0);
	});

	test('style setter accepts strings/null and _attrMap flushes dirty style writes', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.style = 'color: red; display: flex;';
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el._attrMap.get('style'), 'color: red; display: flex;');

		el.style.setProperty('opacity', '0.5');
		assert.equal(
			el._attrMap.get('style'),
			'color: red; display: flex; opacity: 0.5;',
		);

		el.style = null;
		assert.equal(el._attrMap.has('style'), false);
	});
});
