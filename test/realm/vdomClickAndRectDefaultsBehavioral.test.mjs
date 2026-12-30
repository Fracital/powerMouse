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
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualHTMLElement supports click dispatch and disabled click suppression', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const btn = createHtmlElementForTag(doc, 'button');

	let clicks = 0;
	btn.addEventListener('click', () => {
		clicks += 1;
	});
	btn.click();
	assert.equal(clicks, 1);

	btn.disabled = true;
	btn.click();
	assert.equal(clicks, 1);

	btn.disabled = false;
	btn.click();
	assert.equal(clicks, 2);
});
