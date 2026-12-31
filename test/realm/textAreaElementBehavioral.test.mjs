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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTextAreaElement behavioral', () => {
	test('reflects defaultValue/value dirty tracking, rows/cols fallbacks, wrap, and maxLength guard', () => {
		const doc = new VirtualDocument();
		const ta = createHtmlElementForTag(doc, 'textarea');

		assert.equal(ta.type, 'textarea');
		assert.equal(ta.rows, 2);
		assert.equal(ta.cols, 20);
		assert.equal(ta.wrap, 'soft');
		assert.equal(ta.maxLength, -1);

		ta.defaultValue = 'initial';
		assert.equal(ta.value, 'initial');
		assert.equal(ta.textLength, 7);

		ta.value = 'override';
		assert.equal(ta.value, 'override');
		assert.equal(ta.defaultValue, 'initial');
		assert.equal(ta.textLength, 8);

		ta.rows = 0;
		ta.cols = -5;
		assert.equal(ta.rows, 2);
		assert.equal(ta.cols, 20);

		ta.rows = 6.9;
		ta.cols = 80.2;
		ta.wrap = 'hard';
		assert.equal(ta.rows, 6);
		assert.equal(ta.cols, 80);
		assert.equal(ta.wrap, 'hard');

		ta.maxLength = 120;
		assert.equal(ta.maxLength, 120);
		assert.throws(
			() => {
				ta.maxLength = -1;
			},
			(err) => err.name === 'IndexSizeError',
		);

		ta.selectionStart = 4;
		ta.selectionEnd = 7;
		ta.value = 'hi';
		assert.equal(ta.selectionStart, 2);
		assert.equal(ta.selectionEnd, 2);
	});
});
