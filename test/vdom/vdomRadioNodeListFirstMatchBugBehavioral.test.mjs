import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualRadioNodeList } from './src/vdom/VirtualDOM.ts';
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

test('RadioNodeList.value checks only the first matching radio in tree order', async () => {
	const { VirtualDocument, VirtualRadioNodeList, createHtmlElementForTag } =
		await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const form = createHtmlElementForTag(doc, 'form');

	const r1 = createHtmlElementForTag(doc, 'input');
	r1.type = 'radio';
	r1.name = 'g';
	r1.value = 'x';
	const r2 = createHtmlElementForTag(doc, 'input');
	r2.type = 'radio';
	r2.name = 'g';
	r2.value = 'x';
	const r3 = createHtmlElementForTag(doc, 'input');
	r3.type = 'radio';
	r3.name = 'g';
	r3.value = 'y';
	r3.checked = true;

	form.appendChild(r1);
	form.appendChild(r2);
	form.appendChild(r3);

	const list = new VirtualRadioNodeList([r1, r2, r3]);
	list.value = 'x';
	assert.equal(r1.checked, true);
	assert.equal(r2.checked, false);
	assert.equal(r3.checked, false);
	assert.equal(list.value, 'x');
});
