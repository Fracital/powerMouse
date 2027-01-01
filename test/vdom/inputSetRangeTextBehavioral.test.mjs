import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadElements() {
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

test('VirtualHTMLInputElement.setRangeText supports selection modes, clamping, and IndexSizeError', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadElements();
	const doc = new VirtualDocument();
	const input = createHtmlElementForTag(doc, 'input');

	// Replace active selection (no start/end args).
	input.value = 'hello world';
	input.setSelectionRange(6, 11);
	input.setRangeText('stomp');
	assert.equal(input.value, 'hello stomp');
	assert.equal(input.selectionStart, 6);
	assert.equal(input.selectionEnd, 11);

	// selectionMode: 'select', 'start', 'end'.
	input.setRangeText('DOM', 6, 11, 'select');
	assert.equal(input.value, 'hello DOM');
	assert.equal(input.selectionStart, 6);
	assert.equal(input.selectionEnd, 9);

	input.setRangeText('web', 6, 9, 'start');
	assert.equal(input.value, 'hello web');
	assert.equal(input.selectionStart, 6);
	assert.equal(input.selectionEnd, 6);

	input.setRangeText('!', 9, 9, 'end');
	assert.equal(input.value, 'hello web!');
	assert.equal(input.selectionStart, 10);
	assert.equal(input.selectionEnd, 10);

	// preserve shifts selection that sits after the replaced range.
	input.setSelectionRange(7, 10);
	input.setRangeText('hey', 0, 5, 'preserve');
	assert.equal(input.value, 'hey web!');
	assert.equal(input.selectionStart, 5);
	assert.equal(input.selectionEnd, 8);

	// start > end throws IndexSizeError.
	assert.throws(() => input.setRangeText('x', 5, 2), {
		name: 'IndexSizeError',
	});

	// Out-of-bounds indices clamp cleanly.
	input.setRangeText('?', -3, 999, 'select');
	assert.equal(input.value, '?');
	assert.equal(input.selectionStart, 0);
	assert.equal(input.selectionEnd, 1);
});
