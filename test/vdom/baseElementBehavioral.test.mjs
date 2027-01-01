import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag, VirtualHTMLBaseElement } from './src/vdom/mdnHtmlElements.ts';",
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

test('VirtualHTMLBaseElement exposes href and target getter/setter', async () => {
	const { VirtualDocument, createHtmlElementForTag, VirtualHTMLBaseElement } =
		await loadModules();
	const doc = new VirtualDocument('https://example.com/a/b/index.html');
	doc._onElementCreated = null;
	const base = createHtmlElementForTag(doc, 'base');
	assert.equal(base instanceof VirtualHTMLBaseElement, true);
	assert.equal(base.target, '');
	base.setAttribute('href', '../c/');
	assert.equal(base.href, 'https://example.com/a/c/');
	base.target = '_blank';
	assert.equal(base.target, '_blank');
	assert.equal(base.getAttribute('target'), '_blank');
	base.href = '/root/';
	assert.equal(base.href, 'https://example.com/root/');
});
