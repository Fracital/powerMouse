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

test('VirtualHTMLOptionElement.cloneNode preserves dirty selectedness and cascades to select', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const opt = el('option');
	opt.defaultSelected = false;
	opt.selected = true;
	assert.equal(opt.cloneNode(true).selected, true);
	assert.equal(opt.cloneNode(false).selected, true);

	const select = el('select');
	const o1 = el('option');
	o1.value = 'a';
	const o2 = el('option');
	o2.value = 'b';
	select.appendChild(o1);
	select.appendChild(o2);
	select.selectedIndex = 1;
	assert.equal(select.value, 'b');

	const clonedSelect = select.cloneNode(true);
	assert.equal(clonedSelect.selectedIndex, 1);
	assert.equal(clonedSelect.value, 'b');
});
