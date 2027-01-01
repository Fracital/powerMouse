import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('tr.insertCell and deleteCell direct _childNodes walk preserve exact parity and bounds errors', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModule();
	const doc = new VirtualDocument();
	const tr = createHtmlElementForTag(doc, 'tr');

	// Empty row deleteCell throws IndexSizeError.
	assert.throws(() => tr.deleteCell(-1), { name: 'IndexSizeError' });
	assert.throws(() => tr.deleteCell(0), { name: 'IndexSizeError' });
	assert.throws(() => tr.insertCell(-2), { name: 'IndexSizeError' });
	assert.throws(() => tr.insertCell(1), { name: 'IndexSizeError' });

	// Interleave a non-cell element (comment/text/span) to ensure only td/th count.
	tr.appendChild(createHtmlElementForTag(doc, 'span'));
	const c0 = tr.insertCell(-1);
	c0.textContent = 'a';
	const th = createHtmlElementForTag(doc, 'th');
	th.textContent = 'h';
	tr.appendChild(th);
	const c1 = tr.insertCell(1);
	c1.textContent = 'b';
	const cEnd = tr.insertCell(3);
	cEnd.textContent = 'end';
	assert.deepEqual(
		tr.cells.map((el) => el.textContent),
		['a', 'b', 'h', 'end'],
	);

	// Out-of-bounds insert/delete throw IndexSizeError.
	assert.throws(() => tr.insertCell(5), { name: 'IndexSizeError' });
	assert.throws(() => tr.deleteCell(4), { name: 'IndexSizeError' });
	assert.throws(() => tr.deleteCell(-2), { name: 'IndexSizeError' });

	// Delete middle, end (-1), and head.
	tr.deleteCell(1);
	assert.deepEqual(
		tr.cells.map((el) => el.textContent),
		['a', 'h', 'end'],
	);
	tr.deleteCell(-1);
	assert.deepEqual(
		tr.cells.map((el) => el.textContent),
		['a', 'h'],
	);
	tr.deleteCell(0);
	assert.deepEqual(
		tr.cells.map((el) => el.textContent),
		['h'],
	);
	tr.deleteCell(-1);
	assert.equal(tr.cells.length, 0);
	assert.throws(() => tr.deleteCell(-1), { name: 'IndexSizeError' });
});
