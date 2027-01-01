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

test('VirtualHTMLElement reflects role, ariaLabel, and ariaHidden to attributes', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const div = createHtmlElementForTag(doc, 'div');

	assert.equal(div.role, null);
	assert.equal(div.ariaLabel, null);
	assert.equal(div.ariaHidden, null);

	div.role = 'button';
	div.ariaLabel = 'Close';
	div.ariaHidden = 'true';
	assert.equal(div.getAttribute('role'), 'button');
	assert.equal(div.getAttribute('aria-label'), 'Close');
	assert.equal(div.getAttribute('aria-hidden'), 'true');
	assert.equal(div.role, 'button');
	assert.equal(div.ariaLabel, 'Close');
	assert.equal(div.ariaHidden, 'true');

	div.role = null;
	div.ariaLabel = null;
	div.ariaHidden = null;
	assert.equal(div.getAttribute('role'), null);
	assert.equal(div.getAttribute('aria-label'), null);
	assert.equal(div.getAttribute('aria-hidden'), null);
});
