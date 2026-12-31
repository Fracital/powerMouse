import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTableElement behavioral', () => {
	test('manages caption, tHead, tFoot ordering and throws HierarchyRequestError on wrong tag', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');
		const div = createHtmlElementForTag(doc, 'div');

		assert.throws(
			() => {
				table.caption = div;
			},
			(err) => err.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => {
				table.tHead = div;
			},
			(err) => err.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => {
				table.tFoot = div;
			},
			(err) => err.name === 'HierarchyRequestError',
		);

		const tfoot = table.createTFoot();
		const thead = table.createTHead();
		const caption = table.createCaption();
		assert.equal(table.createCaption(), caption);
		assert.equal(table.createTHead(), thead);
		assert.equal(table.createTFoot(), tfoot);
		assert.deepEqual(
			table.children.map((c) => c.localName),
			['caption', 'thead', 'tfoot'],
		);

		table.deleteCaption();
		table.deleteTHead();
		table.deleteTFoot();
		assert.equal(table.children.length, 0);
	});

	test('insertRow, deleteRow, and rows preserve thead/tbody/tfoot order and validate indices', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');

		const r0 = table.insertRow();
		assert.equal(table.tBodies.length, 1);
		r0.id = 'body-0';

		const rTop = table.insertRow(0);
		rTop.id = 'body-top';

		const thead = table.createTHead();
		const hr = createHtmlElementForTag(doc, 'tr');
		hr.id = 'head-0';
		thead.appendChild(hr);

		const tfoot = table.createTFoot();
		const fr = createHtmlElementForTag(doc, 'tr');
		fr.id = 'foot-0';
		tfoot.appendChild(fr);

		assert.deepEqual(
			table.rows.map((r) => r.id),
			['head-0', 'body-top', 'body-0', 'foot-0'],
		);

		assert.throws(
			() => table.insertRow(99),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => table.insertRow(NaN),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => table.deleteRow(99),
			(err) => err.name === 'IndexSizeError',
		);

		table.deleteRow(-1);
		assert.deepEqual(
			table.rows.map((r) => r.id),
			['head-0', 'body-top', 'body-0'],
		);
		table.deleteRow(1);
		assert.deepEqual(
			table.rows.map((r) => r.id),
			['head-0', 'body-0'],
		);
	});
});
