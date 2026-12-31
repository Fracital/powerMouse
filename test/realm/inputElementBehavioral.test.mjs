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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLInputElement behavioral', () => {
	test('handles type fallback, dirty value/checked tracking, and valueAsNumber', () => {
		const doc = new VirtualDocument();
		const input = createHtmlElementForTag(doc, 'input');

		assert.equal(input.type, 'text');
		input.type = 'UNKNOWN';
		assert.equal(input.type, 'text');

		input.type = 'checkbox';
		assert.equal(input.value, 'on');
		assert.equal(input.checked, false);
		input.defaultChecked = true;
		assert.equal(input.checked, true);
		input.checked = false;
		assert.equal(input.checked, false);
		assert.equal(input.defaultChecked, true);

		input.type = 'text';
		assert.equal(Number.isNaN(input.valueAsNumber), true);
		input.defaultValue = 'init';
		assert.equal(input.value, 'init');

		input.type = 'number';
		input.valueAsNumber = 42.5;
		assert.equal(input.value, '42.5');
		assert.equal(input.valueAsNumber, 42.5);
		input.valueAsNumber = NaN;
		assert.equal(input.value, '');
		assert.equal(Number.isNaN(input.valueAsNumber), true);

		input.value = 'abcdef';
		input.selectionStart = 3;
		input.selectionEnd = 5;
		input.value = 'x';
		assert.equal(input.selectionStart, 1);
		assert.equal(input.selectionEnd, 1);
	});
});
