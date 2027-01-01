import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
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
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('input and textarea setRangeText reject invalid selectionMode with TypeError', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');

	const input = createHtmlElementForTag(doc, 'input');
	input.value = 'abcdef';
	assert.throws(() => input.setRangeText('X', 1, 2, 'bogus'), TypeError);
	assert.equal(input.value, 'abcdef');

	const textarea = createHtmlElementForTag(doc, 'textarea');
	textarea.value = 'abcdef';
	assert.throws(() => textarea.setRangeText('X', 1, 2, 'bogus'), TypeError);
	assert.equal(textarea.value, 'abcdef');

	textarea.setRangeText('XY', 1, 3, 'start');
	assert.equal(textarea.value, 'aXYdef');
	assert.equal(textarea.selectionStart, 1);
	assert.equal(textarea.selectionEnd, 1);
});
