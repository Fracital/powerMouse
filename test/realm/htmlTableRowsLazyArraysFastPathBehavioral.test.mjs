import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('HTMLTableElement.rows preserves thead -> tbody/direct tr -> tfoot ordering across lazy array fast path', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();

	// Case 1: tbody only (fast path returns bodyRows directly)
	{
		const table = createHtmlElementForTag(doc, 'table');
		const tbody = createHtmlElementForTag(doc, 'tbody');
		const r1 = createHtmlElementForTag(doc, 'tr');
		r1.id = 'r1';
		const r2 = createHtmlElementForTag(doc, 'tr');
		r2.id = 'r2';
		tbody.appendChild(r1);
		tbody.appendChild(r2);
		table.appendChild(tbody);
		assert.deepEqual(
			table.rows.map((r) => r.id),
			['r1', 'r2'],
		);
	}

	// Case 2: direct tr only
	{
		const table = createHtmlElementForTag(doc, 'table');
		const r1 = createHtmlElementForTag(doc, 'tr');
		r1.id = 'd1';
		table.appendChild(r1);
		assert.deepEqual(
			table.rows.map((r) => r.id),
			['d1'],
		);
	}

	// Case 3: tfoot appended first, direct tr, tbody, thead appended last
	{
		const table = createHtmlElementForTag(doc, 'table');
		const tfoot = createHtmlElementForTag(doc, 'tfoot');
		const rf = createHtmlElementForTag(doc, 'tr');
		rf.id = 'f';
		tfoot.appendChild(rf);

		const rd = createHtmlElementForTag(doc, 'tr');
		rd.id = 'd';

		const tbody = createHtmlElementForTag(doc, 'tbody');
		const rb = createHtmlElementForTag(doc, 'tr');
		rb.id = 'b';
		tbody.appendChild(rb);

		const thead = createHtmlElementForTag(doc, 'thead');
		const rh = createHtmlElementForTag(doc, 'tr');
		rh.id = 'h';
		thead.appendChild(rh);

		table.appendChild(tfoot);
		table.appendChild(rd);
		table.appendChild(tbody);
		table.appendChild(thead);

		assert.deepEqual(
			table.rows.map((r) => r.id),
			['h', 'd', 'b', 'f'],
		);
	}
});
