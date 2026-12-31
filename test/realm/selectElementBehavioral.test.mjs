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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLSelectElement behavioral', () => {
	test('handles type, size clamping, length grow/shrink, and selectedIndex/selectedOptions', () => {
		const doc = new VirtualDocument();
		const select = createHtmlElementForTag(doc, 'select');

		assert.equal(select.type, 'select-one');
		assert.equal(select.selectedIndex, -1);
		assert.equal(select.size, 0);

		select.size = -5;
		assert.equal(select.size, 0);
		select.size = 3.9;
		assert.equal(select.size, 3);

		select.length = 3;
		assert.equal(select.length, 3);
		select.options[0].disabled = true;
		select.options[1].value = 'b';
		select.options[2].value = 'c';
		assert.equal(select.selectedIndex, 1);
		assert.equal(select.selectedOptions.length, 1);
		assert.equal(select.selectedOptions[0].value, 'b');

		select.selectedIndex = 2;
		assert.equal(select.selectedIndex, 2);
		assert.equal(select.selectedOptions[0].value, 'c');

		select.multiple = true;
		assert.equal(select.type, 'select-multiple');
		select.options[1].selected = true;
		assert.equal(select.selectedOptions.length, 2);

		select.length = 2;
		assert.equal(select.length, 2);
	});
});
