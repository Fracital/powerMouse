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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLInputElement validity behavioral', () => {
	test('computes email, url, pattern, length, customError, and checkValidity invalid event', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');

		input.required = true;
		assert.equal(input.validity.valueMissing, true);
		assert.equal(input.validationMessage, 'Please fill out this field.');

		let invalidEvents = 0;
		input.addEventListener('invalid', () => {
			invalidEvents += 1;
		});
		assert.equal(input.checkValidity(), false);
		assert.equal(invalidEvents, 1);

		input.type = 'email';
		input.value = 'not-an-email';
		assert.equal(input.validity.typeMismatch, true);
		input.value = 'a@b.test';
		assert.equal(input.validity.valid, true);

		input.type = 'url';
		input.value = 'not a url';
		assert.equal(input.validity.typeMismatch, true);
		input.value = 'https://example.test/';
		assert.equal(input.validity.valid, true);

		input.type = 'text';
		input.pattern = '[0-9]+';
		input.minLength = 3;
		input.maxLength = 5;
		input.value = '12';
		assert.equal(input.validity.tooShort, true);
		input.value = '123456';
		assert.equal(input.validity.tooLong, true);
		input.value = 'abc';
		assert.equal(input.validity.patternMismatch, true);
		input.value = '1234';
		assert.equal(input.validity.valid, true);

		input.setCustomValidity('Nope');
		assert.equal(input.validity.customError, true);
		assert.equal(input.validationMessage, 'Nope');
		input.setCustomValidity('');
		assert.equal(input.validity.valid, true);
		assert.equal(input.checkValidity(), true);
	});

	test('computes number badInput, rangeUnderflow, rangeOverflow, and stepMismatch', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');
		input.type = 'number';
		input.setAttribute('min', '0');
		input.setAttribute('max', '10');
		input.setAttribute('step', '2');

		input.value = 'abc';
		assert.equal(input.validity.badInput, true);

		input.value = '-2';
		assert.equal(input.validity.rangeUnderflow, true);

		input.value = '12';
		assert.equal(input.validity.rangeOverflow, true);

		input.value = '3';
		assert.equal(input.validity.stepMismatch, true);

		input.value = '4';
		assert.equal(input.validity.valid, true);
	});
});
