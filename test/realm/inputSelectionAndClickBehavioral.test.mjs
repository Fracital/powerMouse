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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLInputElement selection and click behavioral', () => {
	test('handles select(), setSelectionRange clamping, and direction validation', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');
		input.value = 'abcdef';

		let selectEvents = 0;
		input.addEventListener('select', () => {
			selectEvents += 1;
		});

		input.select();
		assert.equal(input.selectionStart, 0);
		assert.equal(input.selectionEnd, 6);
		assert.equal(input.selectionDirection, 'none');
		assert.equal(selectEvents, 1);

		input.setSelectionRange(-2, 100, 'forward');
		assert.equal(input.selectionStart, 0);
		assert.equal(input.selectionEnd, 6);
		assert.equal(input.selectionDirection, 'forward');

		input.setSelectionRange(4, 2, 'backward');
		assert.equal(input.selectionStart, 4);
		assert.equal(input.selectionEnd, 4);
		assert.equal(input.selectionDirection, 'backward');

		input.setSelectionRange(1, null, 'invalid');
		assert.equal(input.selectionStart, 1);
		assert.equal(input.selectionEnd, 6);
		assert.equal(input.selectionDirection, 'none');
	});

	test('click() toggles checkbox and rolls back checked state when canceled', () => {
		const doc = new VirtualDocument();
		const cb = createHtmlElementForTag(doc, 'input');
		cb.type = 'checkbox';
		assert.equal(cb.checked, false);

		cb.click();
		assert.equal(cb.checked, true);

		const cancelOnce = (ev) => {
			assert.equal(cb.checked, false);
			ev.preventDefault();
			cb.removeEventListener('click', cancelOnce);
		};
		cb.addEventListener('click', cancelOnce);
		cb.click();
		assert.equal(cb.checked, true);

		cb.disabled = true;
		cb.click();
		assert.equal(cb.checked, true);
	});
});
