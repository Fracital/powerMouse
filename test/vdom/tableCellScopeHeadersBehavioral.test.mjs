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

test('HTMLTableCellElement reflects scope and headers attributes', () => {
	const doc = new VirtualDocument();
	const th = createHtmlElementForTag(doc, 'th');
	const td = createHtmlElementForTag(doc, 'td');

	assert.equal(th.scope, '');
	assert.equal(th.headers, '');

	th.scope = 'COL';
	assert.equal(th.getAttribute('scope'), 'COL');
	assert.equal(th.scope, 'col');

	th.scope = 'rowgroup';
	assert.equal(th.scope, 'rowgroup');

	th.scope = 'invalid';
	assert.equal(th.scope, '');

	td.headers = 'h1 h2';
	assert.equal(td.getAttribute('headers'), 'h1 h2');
	assert.equal(td.headers, 'h1 h2');

	td.removeAttribute('headers');
	assert.equal(td.headers, '');
});
