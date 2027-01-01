import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag, VirtualHTMLTableSectionElement } from './src/vdom/mdnHtmlElements.ts';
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
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('VirtualHTMLTableSectionElement supports rows, insertRow, deleteRow, and IndexSizeError', async () => {
	const {
		VirtualDocument,
		createHtmlElementForTag,
		VirtualHTMLTableSectionElement,
	} = await loadVdom();
	const doc = new VirtualDocument();
	const table = createHtmlElementForTag(doc, 'table', 1);

	for (const tag of ['thead', 'tbody', 'tfoot']) {
		const sec = createHtmlElementForTag(doc, tag);
		assert.equal(sec instanceof VirtualHTMLTableSectionElement, true);
		assert.equal(
			Object.prototype.toString.call(sec),
			'[object HTMLTableSectionElement]',
		);
		table.appendChild(sec);
		assert.deepEqual(sec.rows, []);

		const r0 = sec.insertRow();
		r0.setAttribute('data-id', 'first');
		const r2 = sec.insertRow(-1);
		r2.setAttribute('data-id', 'last');
		const r1 = sec.insertRow(1);
		r1.setAttribute('data-id', 'mid');
		assert.deepEqual(
			sec.rows.map((r) => r.getAttribute('data-id')),
			['first', 'mid', 'last'],
		);
		assert.equal(r1.sectionRowIndex, 1);

		assert.throws(
			() => sec.insertRow(-2),
			(err) => err?.name === 'IndexSizeError',
		);
		assert.throws(
			() => sec.insertRow(4),
			(err) => err?.name === 'IndexSizeError',
		);

		sec.deleteRow(1);
		assert.deepEqual(
			sec.rows.map((r) => r.getAttribute('data-id')),
			['first', 'last'],
		);
		sec.deleteRow(-1);
		assert.deepEqual(
			sec.rows.map((r) => r.getAttribute('data-id')),
			['first'],
		);
		assert.throws(
			() => sec.deleteRow(-2),
			(err) => err?.name === 'IndexSizeError',
		);
		assert.throws(
			() => sec.deleteRow(1),
			(err) => err?.name === 'IndexSizeError',
		);
		sec.deleteRow(0);
		assert.deepEqual(sec.rows, []);
		assert.throws(
			() => sec.deleteRow(-1),
			(err) => err?.name === 'IndexSizeError',
		);
	}
});
