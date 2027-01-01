import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTableModule() {
	const dir = path.join(process.cwd(), 'src/vdom');
	const wrapper = `export { VirtualDocument } from './VirtualDOM.ts'; export { createHtmlElementForTag } from './mdnHtmlElements.ts';`;
	const res = await esbuild.build({
		stdin: {
			contents: wrapper,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'wrapper.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`
	);
}

function rowIds(table) {
	return table.rows.map((r) => r.getAttribute('id'));
}

test('table.rows, insertRow, and deleteRow preserve exact order and errors on tbody-only tables', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadTableModule();
	const doc = new VirtualDocument('https://example.com/');
	const table = createHtmlElementForTag(doc, 'table');

	assert.deepEqual(table.rows, []);
	assert.throws(() => table.deleteRow(-1), { name: 'IndexSizeError' });
	assert.throws(() => table.deleteRow(0), { name: 'IndexSizeError' });
	assert.throws(() => table.insertRow(-2), { name: 'IndexSizeError' });
	assert.throws(() => table.insertRow(1), { name: 'IndexSizeError' });

	// Default insertRow() creates a tbody and appends the first row.
	const r0 = table.insertRow();
	r0.setAttribute('id', 'r0');
	assert.equal(table.tBodies.length, 1);
	assert.deepEqual(rowIds(table), ['r0']);

	// Head, middle, tail, and -1 insertions.
	const rHead = table.insertRow(0);
	rHead.setAttribute('id', 'head');
	assert.deepEqual(rowIds(table), ['head', 'r0']);

	const rTail = table.insertRow(-1);
	rTail.setAttribute('id', 'tail');
	assert.deepEqual(rowIds(table), ['head', 'r0', 'tail']);

	const rEnd = table.insertRow(3);
	rEnd.setAttribute('id', 'end');
	assert.deepEqual(rowIds(table), ['head', 'r0', 'tail', 'end']);

	const rMid = table.insertRow(2);
	rMid.setAttribute('id', 'mid');
	assert.deepEqual(rowIds(table), ['head', 'r0', 'mid', 'tail', 'end']);

	assert.throws(() => table.insertRow(6), { name: 'IndexSizeError' });
	assert.throws(() => table.deleteRow(5), { name: 'IndexSizeError' });
	assert.throws(() => table.deleteRow(-2), { name: 'IndexSizeError' });

	// Head, middle, tail, and -1 deletions.
	table.deleteRow(2);
	assert.deepEqual(rowIds(table), ['head', 'r0', 'tail', 'end']);
	table.deleteRow(0);
	assert.deepEqual(rowIds(table), ['r0', 'tail', 'end']);
	table.deleteRow(-1);
	assert.deepEqual(rowIds(table), ['r0', 'tail']);
	table.deleteRow(1);
	assert.deepEqual(rowIds(table), ['r0']);
	table.deleteRow(0);
	assert.deepEqual(rowIds(table), []);
	assert.throws(() => table.deleteRow(-1), { name: 'IndexSizeError' });
});

test('table.rows, insertRow, and deleteRow preserve exact order with thead, multiple tbodies, direct tr, and tfoot', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadTableModule();
	const doc = new VirtualDocument('https://example.com/');
	const table = createHtmlElementForTag(doc, 'table');

	const tfoot = table.createTFoot();
	const fr = createHtmlElementForTag(doc, 'tr');
	fr.setAttribute('id', 'fr');
	tfoot.appendChild(fr);

	const tbody1 = table.createTBody();
	const b1 = createHtmlElementForTag(doc, 'tr');
	b1.setAttribute('id', 'b1');
	tbody1.appendChild(b1);

	const directTr = createHtmlElementForTag(doc, 'tr');
	directTr.setAttribute('id', 'direct');
	table.appendChild(directTr);

	const tbody2 = table.createTBody();
	const b2 = createHtmlElementForTag(doc, 'tr');
	b2.setAttribute('id', 'b2');
	tbody2.appendChild(b2);

	const thead = table.createTHead();
	const hr = createHtmlElementForTag(doc, 'tr');
	hr.setAttribute('id', 'hr');
	thead.appendChild(hr);

	assert.deepEqual(rowIds(table), ['hr', 'b1', 'direct', 'b2', 'fr']);

	const insHead = table.insertRow(0);
	insHead.setAttribute('id', 'ins-head');
	assert.deepEqual(rowIds(table), [
		'ins-head',
		'hr',
		'b1',
		'direct',
		'b2',
		'fr',
	]);

	const insMid = table.insertRow(3);
	insMid.setAttribute('id', 'ins-mid');
	assert.deepEqual(rowIds(table), [
		'ins-head',
		'hr',
		'b1',
		'ins-mid',
		'direct',
		'b2',
		'fr',
	]);

	const insTail = table.insertRow(-1);
	insTail.setAttribute('id', 'ins-tail');
	assert.deepEqual(rowIds(table), [
		'ins-head',
		'hr',
		'b1',
		'ins-mid',
		'direct',
		'b2',
		'fr',
		'ins-tail',
	]);

	assert.throws(() => table.insertRow(9), { name: 'IndexSizeError' });
	assert.throws(() => table.deleteRow(8), { name: 'IndexSizeError' });

	table.deleteRow(3);
	table.deleteRow(0);
	table.deleteRow(-1);
	assert.deepEqual(rowIds(table), ['hr', 'b1', 'direct', 'b2', 'fr']);
});
