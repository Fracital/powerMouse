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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLOptionElement behavioral', () => {
	test('reflects text/label/value fallbacks, index, single-select exclusion, and _reset()', () => {
		const doc = new VirtualDocument();
		const select = createHtmlElementForTag(doc, 'select');
		const optA = createHtmlElementForTag(doc, 'option');
		const optB = createHtmlElementForTag(doc, 'option');
		optA.text = '  Alpha   One  ';
		optA.defaultSelected = true;
		optB.text = 'Beta';
		select.appendChild(optA);
		select.appendChild(optB);

		assert.equal(optA.text, 'Alpha One');
		assert.equal(optA.label, 'Alpha One');
		assert.equal(optA.value, 'Alpha One');
		assert.equal(optA.index, 0);
		assert.equal(optB.index, 1);
		assert.equal(optA.selected, true);
		assert.equal(optB.selected, false);

		optA.label = 'Custom Label';
		optA.value = 'a1';
		assert.equal(optA.label, 'Custom Label');
		assert.equal(optA.value, 'a1');

		optB.selected = true;
		assert.equal(optA.selected, false);
		assert.equal(optB.selected, true);

		optA._reset();
		optB._reset();
		assert.equal(optA.selected, true);
		assert.equal(optB.selected, false);
	});
});
