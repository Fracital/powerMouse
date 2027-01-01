import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('HTMLTableRowElement rowIndex/sectionRowIndex and HTMLTableCellElement cellIndex follow HTML spec', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const make = (tag) => createHtmlElementForTag(doc, tag);

	// Detached rows and cells return -1.
	const detachedTr = make('tr');
	const detachedTd = make('td');
	assert.equal(detachedTr.rowIndex, -1);
	assert.equal(detachedTr.sectionRowIndex, -1);
	assert.equal(detachedTd.cellIndex, -1);

	const table = make('table');
	// Intentionally append tfoot before thead and tbody to verify logical ordering.
	const tfoot = make('tfoot');
	const rFoot = make('tr');
	tfoot.appendChild(rFoot);

	const tbody = make('tbody');
	const rBody0 = make('tr');
	const rBody1 = make('tr');
	tbody.appendChild(rBody0);
	tbody.appendChild(rBody1);

	const thead = make('thead');
	const rHead = make('tr');
	thead.appendChild(rHead);

	table.appendChild(tfoot);
	table.appendChild(tbody);
	table.appendChild(thead);

	const th0 = make('th');
	const td1 = make('td');
	const td2 = make('td');
	rHead.appendChild(th0);
	rHead.appendChild(td1);
	rHead.appendChild(td2);

	assert.equal(rHead.rowIndex, 0);
	assert.equal(rBody0.rowIndex, 1);
	assert.equal(rBody1.rowIndex, 2);
	assert.equal(rFoot.rowIndex, 3);

	assert.equal(rHead.sectionRowIndex, 0);
	assert.equal(rBody0.sectionRowIndex, 0);
	assert.equal(rBody1.sectionRowIndex, 1);
	assert.equal(rFoot.sectionRowIndex, 0);

	assert.equal(th0.cellIndex, 0);
	assert.equal(td1.cellIndex, 1);
	assert.equal(td2.cellIndex, 2);
	assert.equal(
		Object.prototype.toString.call(td1),
		'[object HTMLTableCellElement]',
	);
	assert.equal(
		Object.prototype.toString.call(th0),
		'[object HTMLTableCellElement]',
	);

	// Direct tr child of table belongs to the body order and counts in sectionRowIndex.
	const directTr = make('tr');
	table.appendChild(directTr);
	assert.equal(directTr.rowIndex, 3);
	assert.equal(rFoot.rowIndex, 4);
	assert.equal(directTr.sectionRowIndex, 0);

	// Non-table parent returns -1 for rowIndex and sectionRowIndex.
	const div = make('div');
	div.appendChild(detachedTr);
	assert.equal(detachedTr.rowIndex, -1);
	assert.equal(detachedTr.sectionRowIndex, -1);
	div.appendChild(detachedTd);
	assert.equal(detachedTd.cellIndex, -1);

	// Row inside section that is not inside a table returns -1 for rowIndex, valid sectionRowIndex.
	const orphanBody = make('tbody');
	const orphanTr = make('tr');
	orphanBody.appendChild(orphanTr);
	assert.equal(orphanTr.rowIndex, -1);
	assert.equal(orphanTr.sectionRowIndex, 0);
});
