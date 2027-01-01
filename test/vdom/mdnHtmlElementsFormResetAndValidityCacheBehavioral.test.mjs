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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLFormElement radio, select, reset, and checkValidity behavioral', () => {
	test('radio mutual exclusion, reset restores defaults, and checkValidity tracks required inputs', () => {
		const doc = new VirtualDocument();
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		html.appendChild(body);
		doc.appendChild(html);

		const form = createHtmlElementForTag(doc, 'form');
		body.appendChild(form);

		const r1 = createHtmlElementForTag(doc, 'input');
		r1.setAttribute('type', 'radio');
		r1.setAttribute('name', 'choice');
		r1.setAttribute('value', 'a');
		r1.setAttribute('checked', '');

		const r2 = createHtmlElementForTag(doc, 'input');
		r2.setAttribute('type', 'radio');
		r2.setAttribute('name', 'choice');
		r2.setAttribute('value', 'b');

		const req = createHtmlElementForTag(doc, 'input');
		req.setAttribute('name', 'email');
		req.setAttribute('required', '');

		const select = createHtmlElementForTag(doc, 'select');
		select.setAttribute('name', 'tier');
		const o1 = createHtmlElementForTag(doc, 'option');
		o1.setAttribute('value', 'free');
		const o2 = createHtmlElementForTag(doc, 'option');
		o2.setAttribute('value', 'pro');
		select.appendChild(o1);
		select.appendChild(o2);

		form.appendChild(r1);
		form.appendChild(r2);
		form.appendChild(req);
		form.appendChild(select);

		assert.equal(form.elements.length, 4);
		assert.equal(form.checkValidity(), false);

		r2.checked = true;
		assert.equal(r1.checked, false);
		assert.equal(r2.checked, true);

		req.value = 'a@example.com';
		assert.equal(form.checkValidity(), true);

		select.value = 'pro';
		assert.equal(select.selectedIndex, 1);

		form.reset();
		assert.equal(r1.checked, true);
		assert.equal(r2.checked, false);
		assert.equal(req.value, '');
		assert.equal(form.checkValidity(), false);

		// Verify cache invalidates when a control is added/removed dynamically.
		const extra = createHtmlElementForTag(doc, 'button');
		form.appendChild(extra);
		assert.equal(form.elements.length, 5);
		form.removeChild(extra);
		assert.equal(form.elements.length, 4);
	});
});
