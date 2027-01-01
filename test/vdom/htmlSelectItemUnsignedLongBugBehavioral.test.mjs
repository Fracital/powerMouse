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

test('VirtualHTMLSelectElement.item converts index as WebIDL unsigned long', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const select = createHtmlElementForTag(doc, 'select');
	const o0 = createHtmlElementForTag(doc, 'option');
	o0.value = 'zero';
	const o1 = createHtmlElementForTag(doc, 'option');
	o1.value = 'one';
	select.appendChild(o0);
	select.appendChild(o1);

	assert.equal(select.item(0), o0);
	assert.equal(select.item(1.9), o1);
	assert.equal(select.item(Number.NaN), o0);
	assert.equal(select.item(-1), null);
	assert.equal(select.item(0x100000000), o0);
	assert.equal(select.item(0x100000001), o1);
});
