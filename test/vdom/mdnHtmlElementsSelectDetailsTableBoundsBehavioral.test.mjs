import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				createHtmlElementForTag,
			} from './src/vdom/mdnHtmlElements.ts';
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

describe('src/vdom/mdnHtmlElements.ts select, option, details, and table bounds behavioral', () => {
	test('VirtualHTMLSelectElement and VirtualHTMLOptionElement handle selection and text fallback', () => {
		const doc = new VirtualDocument();
		const empty = createHtmlElementForTag(doc, 'select');
		assert.equal(empty.selectedIndex, -1);
		assert.equal(empty.value, '');

		const select = createHtmlElementForTag(doc, 'select');
		const o1 = createHtmlElementForTag(doc, 'option');
		o1.setAttribute('value', 'a');
		o1.textContent = 'Alpha';
		const o2 = createHtmlElementForTag(doc, 'option');
		o2.textContent = '  Delta  ';
		select.appendChild(o1);
		select.appendChild(o2);

		assert.equal(select.selectedIndex, 0);
		assert.equal(select.value, 'a');
		assert.equal(o2.value, 'Delta');

		select.value = 'Delta';
		assert.equal(select.selectedIndex, 1);

		select.value = 'missing';
		assert.equal(select.selectedIndex, -1);
	});

	test('VirtualHTMLDetailsElement syncs open attribute and property', () => {
		const doc = new VirtualDocument();
		const details = createHtmlElementForTag(doc, 'details');
		assert.equal(details.open, false);
		details.open = true;
		assert.equal(details.hasAttribute('open'), true);
		details.open = false;
		assert.equal(details.hasAttribute('open'), false);
	});

	test('VirtualHTMLTableElement enforces IndexSizeError bounds on insertRow and deleteRow', () => {
		const doc = new VirtualDocument();
		const table = createHtmlElementForTag(doc, 'table');
		const r0 = table.insertRow(0);
		assert.ok(r0);
		assert.equal(table.rows.length, 1);

		assert.throws(() => table.insertRow(-2), { name: 'IndexSizeError' });
		assert.throws(() => table.insertRow(2), { name: 'IndexSizeError' });
		assert.throws(() => table.deleteRow(5), { name: 'IndexSizeError' });

		table.deleteRow(0);
		assert.equal(table.rows.length, 0);
	});
});
