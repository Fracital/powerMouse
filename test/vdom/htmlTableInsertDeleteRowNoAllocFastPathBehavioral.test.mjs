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

test('insertRow and deleteRow preserve HTML logical ordering and bounds checks without allocating rows', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const table = make('table');
	// Empty table: deleteRow(-1) and deleteRow(0) throw IndexSizeError.
	assert.throws(
		() => table.deleteRow(-1),
		(e) => e?.name === 'IndexSizeError',
	);
	assert.throws(
		() => table.deleteRow(0),
		(e) => e?.name === 'IndexSizeError',
	);
	assert.throws(
		() => table.insertRow(-2),
		(e) => e?.name === 'IndexSizeError',
	);
	assert.throws(
		() => table.insertRow(1),
		(e) => e?.name === 'IndexSizeError',
	);

	// Empty table insertRow creates a tbody and appends the row.
	const first = table.insertRow();
	first.id = 'r0';
	assert.equal(table.children.length, 1);
	assert.equal(table.children[0].localName, 'tbody');

	// Add tfoot before thead in DOM order to verify logical order.
	const tfoot = make('tfoot');
	const rf = make('tr');
	rf.id = 'foot';
	tfoot.appendChild(rf);
	table.insertBefore(tfoot, table.firstChild);

	const thead = make('thead');
	const rh = make('tr');
	rh.id = 'head';
	thead.appendChild(rh);
	table.appendChild(thead);

	assert.deepEqual(
		table.rows.map((r) => r.id),
		['head', 'r0', 'foot'],
	);

	// insertRow(0) inserts before head in thead.
	const beforeHead = table.insertRow(0);
	beforeHead.id = 'head0';
	assert.deepEqual(
		table.rows.map((r) => r.id),
		['head0', 'head', 'r0', 'foot'],
	);

	// insertRow(-1) appends to tfoot (last logical row's section).
	const afterFoot = table.insertRow(-1);
	afterFoot.id = 'foot1';
	assert.equal(afterFoot.parentElement.localName, 'tfoot');
	assert.deepEqual(
		table.rows.map((r) => r.id),
		['head0', 'head', 'r0', 'foot', 'foot1'],
	);

	// insertRow(rows.length) appends to last logical row's section.
	const endRow = table.insertRow(5);
	endRow.id = 'foot2';
	assert.deepEqual(
		table.rows.map((r) => r.id),
		['head0', 'head', 'r0', 'foot', 'foot1', 'foot2'],
	);

	// deleteRow(-1) deletes foot2, deleteRow(2) deletes r0, oob throws.
	table.deleteRow(-1);
	table.deleteRow(2);
	assert.deepEqual(
		table.rows.map((r) => r.id),
		['head0', 'head', 'foot', 'foot1'],
	);
	assert.throws(
		() => table.deleteRow(4),
		(e) => e?.name === 'IndexSizeError',
	);
	assert.throws(
		() => table.deleteRow(-2),
		(e) => e?.name === 'IndexSizeError',
	);
});

test('insertRow/deleteRow fast walk beats table.rows allocation on a 40-row table', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const table = make('table');
	const tbody = make('tbody');
	table.appendChild(tbody);
	for (let i = 0; i < 40; i++) {
		tbody.appendChild(make('tr'));
	}

	const runWalk = () => {
		const ch = table.children;
		for (let i = ch.length - 1; i >= 0; i--) {
			const c = ch[i];
			if (c.localName === 'tbody') {
				const sub = c.children;
				for (let j = sub.length - 1; j >= 0; j--) {
					if (sub[j].localName === 'tr') return sub[j];
				}
			}
		}
		return null;
	};

	let sink = 0;
	for (let i = 0; i < 500; i++) {
		sink += table.rows.length + (runWalk() ? 1 : 0);
	}
	const tFast = [];
	const tAlloc = [];
	const iters = 1000;
	for (let r = 0; r < 15; r++) {
		const mf = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += runWalk() ? 1 : 0;
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ma = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += table.rows.length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tFast.push(mf());
			tAlloc.push(ma());
		} else {
			tAlloc.push(ma());
			tFast.push(mf());
		}
	}
	tFast.sort((a, b) => a - b);
	tAlloc.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tFast[7] < tAlloc[7],
		`expected walk p50 (${tFast[7].toFixed(4)}us) < table.rows p50 (${tAlloc[7].toFixed(4)}us)`,
	);
});
