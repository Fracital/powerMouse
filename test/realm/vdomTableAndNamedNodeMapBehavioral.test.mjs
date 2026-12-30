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

test('HTMLTableElement insertRow, rows, and deleteRow manage table rows accurately', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const table = createHtmlElementForTag(doc, 'table');

	const r0 = table.insertRow();
	assert.equal(table.rows.length, 1);

	const r1 = table.insertRow(0);
	assert.equal(table.rows.length, 2);
	assert.equal(table.rows[0], r1);
	assert.equal(table.rows[1], r0);

	table.deleteRow(0);
	assert.equal(table.rows.length, 1);
	assert.equal(table.rows[0], r0);
});

test('VirtualNamedNodeMap reflects set, get, and remove on element attributes', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	el.setAttribute('id', 'x');
	el.setAttribute('data-v', '1');

	const names = el.getAttributeNames();
	assert.deepEqual(names, ['id', 'data-v']);
	assert.equal(el.getAttribute('id'), 'x');
	el.removeAttribute('id');
	assert.deepEqual(el.getAttributeNames(), ['data-v']);
	assert.equal(el.hasAttribute('id'), false);
});
