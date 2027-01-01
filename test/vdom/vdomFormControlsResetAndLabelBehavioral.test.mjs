import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts HTML form controls association and reset', () => {
	test('associates input, select, textarea, and button with enclosing form and resets state', () => {
		const { doc, body } = makeDoc();
		const form = createHtmlElementForTag(doc, 'form');
		const input = createHtmlElementForTag(doc, 'input');
		input.setAttribute('name', 'user');
		input.setAttribute('value', 'initial');
		const checkbox = createHtmlElementForTag(doc, 'input');
		checkbox.setAttribute('type', 'checkbox');
		checkbox.setAttribute('checked', '');
		const textarea = createHtmlElementForTag(doc, 'textarea');
		textarea.textContent = 'hello';
		const select = createHtmlElementForTag(doc, 'select');
		const optA = createHtmlElementForTag(doc, 'option');
		optA.setAttribute('value', 'a');
		optA.textContent = 'A';
		const optB = createHtmlElementForTag(doc, 'option');
		optB.setAttribute('value', 'b');
		optB.textContent = 'B';
		select.appendChild(optA);
		select.appendChild(optB);
		const button = createHtmlElementForTag(doc, 'button');
		button.setAttribute('type', 'submit');

		form.appendChild(input);
		form.appendChild(checkbox);
		form.appendChild(textarea);
		form.appendChild(select);
		form.appendChild(button);
		body.appendChild(form);

		assert.equal(form.elements.length, 5);
		assert.equal(input.form, form);
		assert.equal(select.form, form);
		assert.equal(textarea.form, form);
		assert.equal(button.form, form);
		assert.equal(select.options.length, 2);
		assert.equal(select.selectedIndex, 0);
		assert.equal(select.value, 'a');

		input.value = 'changed';
		checkbox.checked = false;
		textarea.value = 'edited';
		select.selectedIndex = 1;
		assert.equal(input.value, 'changed');
		assert.equal(checkbox.checked, false);
		assert.equal(textarea.value, 'edited');
		assert.equal(select.value, 'b');

		form.reset();
		assert.equal(input.value, 'initial');
		assert.equal(checkbox.checked, true);
		assert.equal(textarea.value, 'hello');
		assert.equal(select.selectedIndex, 0);
		assert.equal(select.value, 'a');
	});

	test('label associates via for attribute and disabled property reflects attribute', () => {
		const { doc, body } = makeDoc();
		const label = createHtmlElementForTag(doc, 'label');
		label.setAttribute('for', 'email-input');
		const input = createHtmlElementForTag(doc, 'input');
		input.id = 'email-input';
		body.appendChild(label);
		body.appendChild(input);

		assert.equal(label.getAttribute('for'), 'email-input');
		if ('htmlFor' in label) assert.equal(label.htmlFor, 'email-input');
		if ('control' in label) assert.equal(label.control, input);
		assert.equal(input.disabled, false);
		assert.equal(input.matches(':enabled'), true);

		input.disabled = true;
		assert.equal(input.hasAttribute('disabled'), true);
		assert.equal(input.matches(':disabled'), true);
		assert.equal(input.matches(':enabled'), false);

		input.disabled = false;
		assert.equal(input.hasAttribute('disabled'), false);
		assert.equal(input.matches(':enabled'), true);
	});
});
