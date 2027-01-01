import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadMdnHtml() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('HTMLSelectElement: last selected option wins in single select, all kept in multiple', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadMdnHtml();
	const doc = new VirtualDocument('https://app.example/');

	const sel = createHtmlElementForTag(doc, 'select');
	const o1 = createHtmlElementForTag(doc, 'option');
	o1.setAttribute('value', 'a');
	o1.setAttribute('selected', '');
	const o2 = createHtmlElementForTag(doc, 'option');
	o2.setAttribute('value', 'b');
	o2.setAttribute('selected', '');
	const o3 = createHtmlElementForTag(doc, 'option');
	o3.setAttribute('value', 'c');
	sel.appendChild(o1);
	sel.appendChild(o2);
	sel.appendChild(o3);

	assert.equal(sel.selectedIndex, 1);
	assert.equal(sel.value, 'b');
	assert.equal(o1.selected, false);
	assert.equal(o2.selected, true);
	assert.equal(o3.selected, false);

	// multiple select keeps all selected options
	const multi = createHtmlElementForTag(doc, 'select');
	multi.setAttribute('multiple', '');
	const m1 = createHtmlElementForTag(doc, 'option');
	m1.setAttribute('value', 'x');
	m1.setAttribute('selected', '');
	const m2 = createHtmlElementForTag(doc, 'option');
	m2.setAttribute('value', 'y');
	m2.setAttribute('selected', '');
	multi.appendChild(m1);
	multi.appendChild(m2);

	assert.equal(m1.selected, true);
	assert.equal(m2.selected, true);
	assert.equal(multi.selectedOptions.length, 2);
});
