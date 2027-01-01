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

test('HTMLStyleElement.sheet is null when disconnected and returns sheet when connected', () => {
	const doc = new VirtualDocument();
	const head = createHtmlElementForTag(doc, 'head');
	doc.appendChild(head);

	const style = createHtmlElementForTag(doc, 'style');
	style.textContent = '.a { color: red; }';
	assert.equal(style.isConnected, false);
	assert.equal(style.sheet, null);

	head.appendChild(style);
	assert.equal(style.isConnected, true);
	assert.ok(style.sheet);
	assert.equal(style.sheet.cssRules.length, 1);

	head.removeChild(style);
	assert.equal(style.isConnected, false);
	assert.equal(style.sheet, null);
});
