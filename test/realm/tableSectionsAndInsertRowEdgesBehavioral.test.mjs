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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTableElement section setters and edge rows behavioral', () => {
	test('valid caption, tHead, and tFoot setters replace existing sections in spec order', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');
		const cap1 = createHtmlElementForTag(doc, 'caption');
		const cap2 = createHtmlElementForTag(doc, 'caption');
		const head1 = createHtmlElementForTag(doc, 'thead');
		const head2 = createHtmlElementForTag(doc, 'thead');
		const foot1 = createHtmlElementForTag(doc, 'tfoot');
		const foot2 = createHtmlElementForTag(doc, 'tfoot');
		const body = table.createTBody();

		table.tFoot = foot1;
		table.tHead = head1;
		table.caption = cap1;
		assert.deepEqual(table.children, [cap1, head1, body, foot1]);

		table.caption = cap2;
		table.tHead = head2;
		table.tFoot = foot2;
		assert.deepEqual(table.children, [cap2, head2, body, foot2]);

		table.caption = null;
		table.tHead = null;
		table.tFoot = null;
		assert.deepEqual(table.children, [body]);
	});

	test('includes direct <tr> children in rows and appends at index=rows.length', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');
		const directRow = createHtmlElementForTag(doc, 'tr');
		directRow.id = 'direct';
		table.appendChild(directRow);

		const appended = table.insertRow(1);
		appended.id = 'after-direct';
		assert.equal(appended.parentNode, table);
		assert.deepEqual(
			table.rows.map((r) => r.id),
			['direct', 'after-direct'],
		);

		assert.throws(
			() => table.deleteRow(Number.NaN),
			(err) => err?.name === 'IndexSizeError',
		);
	});
});
