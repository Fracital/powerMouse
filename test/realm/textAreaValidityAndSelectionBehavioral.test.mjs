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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTextAreaElement validity and selection behavioral', () => {
	test('computes willValidate, valueMissing, tooShort, tooLong, customError, and invalid event', () => {
		const doc = new VirtualDocument();
		const ta = createHtmlElementForTag(doc, 'textarea');

		assert.equal(ta.willValidate, true);
		ta.required = true;
		assert.equal(ta.validity.valueMissing, true);
		assert.equal(ta.validationMessage, 'Please fill out this field.');

		let invalids = 0;
		ta.addEventListener('invalid', () => {
			invalids += 1;
		});
		assert.equal(ta.checkValidity(), false);
		assert.equal(invalids, 1);

		ta.readOnly = true;
		assert.equal(ta.willValidate, false);
		assert.equal(ta.validity.valid, true);
		ta.readOnly = false;

		ta.minLength = 3;
		ta.maxLength = 5;
		ta.value = 'ab';
		assert.equal(ta.validity.tooShort, true);
		ta.value = 'abcdef';
		assert.equal(ta.validity.tooLong, true);
		ta.value = 'abcd';
		assert.equal(ta.validity.valid, true);

		ta.setCustomValidity('Bad note');
		assert.equal(ta.validity.customError, true);
		assert.equal(ta.validationMessage, 'Bad note');
		ta.setCustomValidity('');
		assert.equal(ta.checkValidity(), true);
	});

	test('cross-clamps selectionStart and selectionEnd within value length', () => {
		const doc = new VirtualDocument();
		const ta = createHtmlElementForTag(doc, 'textarea');
		ta.value = 'hello world';

		ta.selectionStart = 5;
		assert.equal(ta.selectionStart, 5);
		assert.equal(ta.selectionEnd, 5);

		ta.selectionEnd = 9;
		assert.equal(ta.selectionEnd, 9);

		ta.selectionEnd = 2;
		assert.equal(ta.selectionStart, 2);
		assert.equal(ta.selectionEnd, 2);

		ta.selectionStart = 99;
		assert.equal(ta.selectionStart, 11);
		assert.equal(ta.selectionEnd, 11);
	});
});
