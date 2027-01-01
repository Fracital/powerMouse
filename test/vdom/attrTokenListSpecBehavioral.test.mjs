import assert from 'node:assert/strict';
import test from 'node:test';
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
	logLevel: 'silent',
});
const { VirtualDocument, createHtmlElementForTag } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualAttributeTokenList keeps empty attribute and uses strict ASCII whitespace', () => {
	const doc = new VirtualDocument();
	const a = createHtmlElementForTag(doc, 'a');

	// Removing last token keeps attribute as '' (critical for iframe.sandbox).
	a.relList.add('noopener');
	a.relList.remove('noopener');
	assert.equal(a.getAttribute('rel'), '');
	assert.equal(a.hasAttribute('rel'), true);

	const iframe = createHtmlElementForTag(doc, 'iframe');
	iframe.sandbox.add('allow-scripts');
	iframe.sandbox.remove('allow-scripts');
	assert.equal(iframe.getAttribute('sandbox'), '');
	assert.equal(iframe.hasAttribute('sandbox'), true);

	// NBSP and vertical tab are not token separators.
	a.setAttribute('rel', 'a\u00a0b');
	assert.equal(a.relList.length, 1);
	a.relList.add('x\u00a0y');
	assert.equal(a.relList.contains('x\u00a0y'), true);

	a.setAttribute('rel', 'c\x0bd');
	assert.equal(a.relList.length, 1);
	a.relList.add('x\x0by');
	assert.equal(a.relList.contains('x\x0by'), true);
});
