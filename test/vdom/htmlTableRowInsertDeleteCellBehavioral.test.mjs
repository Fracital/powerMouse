import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const vdomEntry = path.resolve('src/vdom/VirtualDOM.ts');
	const htmlEntry = path.resolve('src/vdom/mdnHtmlElements.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(vdomEntry)};\nexport { createHtmlElementForTag } from ${JSON.stringify(htmlEntry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLTableRowElement', () => {
	it('inserts and deletes cells with IndexSizeError bounds checks', async () => {
		const { VirtualDocument, createHtmlElementForTag } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const table = createHtmlElementForTag(doc, 'table');
		const row = table.insertRow();

		assert.equal(
			Object.prototype.toString.call(row),
			'[object HTMLTableRowElement]',
		);
		assert.equal(row.cells.length, 0);

		const c0 = row.insertCell();
		c0.textContent = 'a';
		const c2 = row.insertCell(-1);
		c2.textContent = 'c';
		const c1 = row.insertCell(1);
		c1.textContent = 'b';
		assert.deepEqual(
			row.cells.map((c) => c.textContent),
			['a', 'b', 'c'],
		);

		assert.throws(
			() => row.insertCell(-2),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => row.insertCell(4),
			(err) => err.name === 'IndexSizeError',
		);

		row.deleteCell(1);
		assert.deepEqual(
			row.cells.map((c) => c.textContent),
			['a', 'c'],
		);
		row.deleteCell(-1);
		assert.deepEqual(
			row.cells.map((c) => c.textContent),
			['a'],
		);
		assert.throws(
			() => row.deleteCell(2),
			(err) => err.name === 'IndexSizeError',
		);
		assert.throws(
			() => row.deleteCell(-2),
			(err) => err.name === 'IndexSizeError',
		);
	});
});
