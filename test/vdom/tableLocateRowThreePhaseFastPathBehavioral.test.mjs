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

test('VirtualHTMLTableElement insertRow and deleteRow keep logical order without this.rows allocation', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const table = el('table');
	// Intentionally place tfoot before tbody and thead in DOM order.
	const tfoot = el('tfoot');
	const fRow = el('tr');
	fRow.id = 'f0';
	tfoot.appendChild(fRow);

	const tbody = el('tbody');
	const bRow1 = el('tr');
	bRow1.id = 'b0';
	const bRow2 = el('tr');
	bRow2.id = 'b1';
	tbody.appendChild(bRow1);
	tbody.appendChild(bRow2);

	const thead = el('thead');
	const hRow = el('tr');
	hRow.id = 'h0';
	thead.appendChild(hRow);

	table.appendChild(tfoot);
	table.appendChild(tbody);
	table.appendChild(thead);

	const ids = () => table.rows.map((r) => r.id);
	assert.deepEqual(ids(), ['h0', 'b0', 'b1', 'f0']);

	// insertRow(0) inserts in thead before h0.
	const newHead = table.insertRow(0);
	newHead.id = 'h_new';
	assert.deepEqual(ids(), ['h_new', 'h0', 'b0', 'b1', 'f0']);

	// insertRow(-1) appends in tfoot after f0.
	const newFoot = table.insertRow(-1);
	newFoot.id = 'f_new';
	assert.deepEqual(ids(), ['h_new', 'h0', 'b0', 'b1', 'f0', 'f_new']);

	// insertRow(3) inserts in tbody before b1.
	const newMid = table.insertRow(3);
	newMid.id = 'b_mid';
	assert.deepEqual(ids(), ['h_new', 'h0', 'b0', 'b_mid', 'b1', 'f0', 'f_new']);

	// deleteRow(-1) removes f_new; deleteRow(0) removes h_new; deleteRow(2) removes b_mid.
	table.deleteRow(-1);
	table.deleteRow(0);
	table.deleteRow(2);
	assert.deepEqual(ids(), ['h0', 'b0', 'b1', 'f0']);

	// tfoot-only + tbody table (no thead).
	const t2 = el('table');
	const tf2 = el('tfoot');
	const tf2r = el('tr');
	tf2r.id = 'tf2';
	tf2.appendChild(tf2r);
	const tb2 = el('tbody');
	const tb2r = el('tr');
	tb2r.id = 'tb2';
	tb2.appendChild(tb2r);
	t2.appendChild(tf2);
	t2.appendChild(tb2);
	const insEnd = t2.insertRow(-1);
	insEnd.id = 'tf2_end';
	assert.deepEqual(
		t2.rows.map((r) => r.id),
		['tb2', 'tf2', 'tf2_end'],
	);
	t2.deleteRow(-1);
	assert.deepEqual(
		t2.rows.map((r) => r.id),
		['tb2', 'tf2'],
	);
});
