import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadHtmlElements() {
	const result = await esbuild.build({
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('mdnHtmlElements script, image, link, iframe, meta, checkbox, radio, textarea, and button spec checks', async () => {
	const { createHtmlElementForTag, VirtualDocument } = await loadHtmlElements();
	const doc = new VirtualDocument();
	const make = (tag) => createHtmlElementForTag(doc, tag);

	// Script: async defaults to true; defer and noModule reflect attributes.
	const script = make('script');
	assert.equal(script.async, true);
	script.defer = true;
	assert.equal(script.hasAttribute('defer'), true);
	script.noModule = true;
	assert.equal(script.hasAttribute('nomodule'), true);

	// Image: alt, width, height sync with attributes.
	const img = make('img');
	img.alt = 'logo';
	img.width = 120;
	img.height = 60;
	assert.equal(img.getAttribute('alt'), 'logo');
	assert.equal(img.width, 120);
	assert.equal(img.height, 60);

	// Link relList and iframe sandbox support tokens.
	const link = make('link');
	link.rel = 'stylesheet';
	assert.equal(link.relList.contains('stylesheet'), true);
	assert.equal(link.relList.supports('stylesheet'), true);

	const iframe = make('iframe');
	iframe.sandbox.add('allow-scripts');
	assert.equal(iframe.sandbox.contains('allow-scripts'), true);
	assert.equal(iframe.sandbox.supports('allow-scripts'), true);

	// Meta reflects name and content.
	const meta = make('meta');
	meta.name = 'viewport';
	meta.content = 'width=device-width';
	assert.equal(meta.getAttribute('name'), 'viewport');
	assert.equal(meta.getAttribute('content'), 'width=device-width');

	// Checkbox default value, defaultChecked vs dirty checkedness, indeterminate.
	const cb = make('input');
	cb.type = 'checkbox';
	assert.equal(cb.value, 'on');
	cb.defaultChecked = true;
	assert.equal(cb.checked, true);
	cb.checked = false;
	cb.defaultChecked = false;
	assert.equal(cb.checked, false);
	cb.indeterminate = true;
	assert.equal(cb.indeterminate, true);

	// Radio mutual exclusion scoped by form + name.
	const form = make('form');
	const r1 = make('input');
	const r2 = make('input');
	r1.type = 'radio';
	r1.name = 'grp';
	r2.type = 'radio';
	r2.name = 'grp';
	form.appendChild(r1);
	form.appendChild(r2);
	r1.checked = true;
	assert.equal(r1.checked, true);
	r2.checked = true;
	assert.equal(r2.checked, true);
	assert.equal(r1.checked, false);

	// TextArea defaultValue, dirty value, textLength, setSelectionRange.
	const ta = make('textarea');
	ta.textContent = 'hello';
	assert.equal(ta.defaultValue, 'hello');
	assert.equal(ta.value, 'hello');
	assert.equal(ta.textLength, 5);
	ta.value = 'world!';
	assert.equal(ta.defaultValue, 'hello');
	assert.equal(ta.textLength, 6);
	ta.setSelectionRange(1, 4);
	assert.equal(ta.selectionStart, 1);
	assert.equal(ta.selectionEnd, 4);

	// Button type normalization and willValidate.
	const btn = make('button');
	assert.equal(btn.type, 'submit');
	assert.equal(btn.willValidate, true);
	btn.type = 'BUTTON';
	assert.equal(btn.type, 'button');
	assert.equal(btn.willValidate, false);
	btn.type = 'reset';
	assert.equal(btn.type, 'reset');
	btn.type = 'invalid-type';
	assert.equal(btn.type, 'submit');
	btn.disabled = true;
	assert.equal(btn.willValidate, false);
});
