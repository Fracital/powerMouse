import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('form.reset() resets VirtualHTMLOutputElement value to defaultValue', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const form = createHtmlElementForTag(doc, 'form');
	const output = createHtmlElementForTag(doc, 'output');
	output.defaultValue = '0';
	output.value = '42';
	form.appendChild(output);

	assert.equal(output.value, '42');
	assert.equal(output.defaultValue, '0');

	form.reset();
	assert.equal(output.value, '0');
	assert.equal(output.defaultValue, '0');

	// Dirty flag should be cleared so updating defaultValue updates value again.
	output.defaultValue = '7';
	assert.equal(output.value, '7');
});
