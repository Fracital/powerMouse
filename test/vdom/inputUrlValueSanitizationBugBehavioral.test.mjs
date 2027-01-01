import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('url and email inputs strip newlines and leading/trailing ASCII whitespace per HTML 4.10.5.1.4', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();

	const urlInput = createHtmlElementForTag(doc, 'input');
	urlInput.setAttribute('type', 'url');
	urlInput.setAttribute('value', '  \thttps://example.\r\ncom/a\f ');
	assert.equal(urlInput.value, 'https://example.com/a');

	urlInput.value = '\r\n  https://sub.example.org/p?x=1\t\n ';
	assert.equal(urlInput.value, 'https://sub.example.org/p?x=1');

	// Non-ASCII NBSP is preserved (only ASCII whitespace is stripped).
	urlInput.value = '\u00a0https://example.com\u00a0';
	assert.equal(urlInput.value, '\u00a0https://example.com\u00a0');

	const emailInput = createHtmlElementForTag(doc, 'input');
	emailInput.setAttribute('type', 'email');
	emailInput.value = '  \nuser@exam\rple.com\t ';
	assert.equal(emailInput.value, 'user@example.com');

	// Plain text input is unchanged by this sanitization.
	const textInput = createHtmlElementForTag(doc, 'input');
	textInput.setAttribute('type', 'text');
	textInput.value = '  keep spaces  ';
	assert.equal(textInput.value, '  keep spaces  ');
});
