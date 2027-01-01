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
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualHTMLTextAreaElement.cloneNode preserves dirty value', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const ta = createHtmlElementForTag(doc, 'textarea', 1);
	ta.textContent = 'orig';
	ta.value = 'edited';

	const deep = ta.cloneNode(true);
	assert.equal(deep.defaultValue, 'orig');
	assert.equal(deep.value, 'edited');

	const shallow = ta.cloneNode(false);
	assert.equal(shallow.defaultValue, '');
	assert.equal(shallow.value, 'edited');

	// Clean textarea tracks defaultValue instead of locking an empty dirty value.
	const clean = createHtmlElementForTag(doc, 'textarea', 2);
	clean.textContent = 'hello';
	const cleanClone = clean.cloneNode(true);
	assert.equal(cleanClone.value, 'hello');
	cleanClone.textContent = 'updated';
	assert.equal(cleanClone.value, 'updated');
});
