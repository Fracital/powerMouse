import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag, VirtualHTMLTitleElement } from './src/vdom/mdnHtmlElements.ts';",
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

test('VirtualHTMLTitleElement syncs text with textContent', async () => {
	const { VirtualDocument, createHtmlElementForTag, VirtualHTMLTitleElement } =
		await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const title = createHtmlElementForTag(doc, 'title');
	assert.equal(title instanceof VirtualHTMLTitleElement, true);
	assert.equal(title.text, '');
	title.text = 'My Title';
	assert.equal(title.textContent, 'My Title');
	assert.equal(title.text, 'My Title');
	title.textContent = 'Updated';
	assert.equal(title.text, 'Updated');
});
