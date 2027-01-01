import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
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
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualHTMLTableCellElement colSpan and rowSpan reflect and clamp per WHATWG HTML 4.9.11', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const td = el('td');
	assert.equal(td.colSpan, 1);
	assert.equal(td.rowSpan, 1);

	td.setAttribute('colspan', '3');
	td.setAttribute('rowspan', '4');
	assert.equal(td.colSpan, 3);
	assert.equal(td.rowSpan, 4);

	td.colSpan = 2;
	assert.equal(td.getAttribute('colspan'), '2');
	td.colSpan = 0;
	assert.equal(td.colSpan, 1);
	td.colSpan = 5000;
	assert.equal(td.colSpan, 1000);
	assert.equal(td.getAttribute('colspan'), '1000');

	td.setAttribute('colspan', '0');
	assert.equal(td.colSpan, 1);
	td.setAttribute('colspan', '9999');
	assert.equal(td.colSpan, 1000);

	td.rowSpan = 0;
	assert.equal(td.rowSpan, 0);
	assert.equal(td.getAttribute('rowspan'), '0');
	td.rowSpan = 70000;
	assert.equal(td.rowSpan, 65534);
	assert.equal(td.getAttribute('rowspan'), '65534');

	td.setAttribute('rowspan', 'invalid');
	assert.equal(td.rowSpan, 1);

	const th = el('th');
	th.colSpan = 2;
	th.rowSpan = 3;
	assert.equal(th.colSpan, 2);
	assert.equal(th.rowSpan, 3);
});
