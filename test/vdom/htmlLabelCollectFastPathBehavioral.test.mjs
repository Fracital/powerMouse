import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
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
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].text).toString('base64');
	return await import(url);
}

test('input.labels preserves for=, wrapped, empty for=, and duplicate-id semantics in tree order', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 1);

	const inp1 = createHtmlElementForTag(doc, 'input', 2);
	inp1.setAttribute('id', 'dup');
	const inp2 = createHtmlElementForTag(doc, 'input', 3);
	inp2.setAttribute('id', 'dup');
	const inpNoId = createHtmlElementForTag(doc, 'input', 4);

	const lblForDup1 = createHtmlElementForTag(doc, 'label', 5);
	lblForDup1.setAttribute('for', 'dup');
	const lblEmptyFor = createHtmlElementForTag(doc, 'label', 6);
	lblEmptyFor.setAttribute('for', '');
	const lblWrap1 = createHtmlElementForTag(doc, 'label', 7);
	const lblWrapNoId = createHtmlElementForTag(doc, 'label', 8);
	const lblForDup2 = createHtmlElementForTag(doc, 'label', 9);
	lblForDup2.setAttribute('for', 'dup');
	const lblOther = createHtmlElementForTag(doc, 'label', 10);
	lblOther.setAttribute('for', 'missing');

	lblWrap1.appendChild(inp1);
	lblEmptyFor.appendChild(inp2);
	lblWrapNoId.appendChild(inpNoId);
	form.appendChild(lblForDup1);
	form.appendChild(lblEmptyFor);
	form.appendChild(lblWrap1);
	form.appendChild(lblWrapNoId);
	form.appendChild(lblForDup2);
	form.appendChild(lblOther);
	doc.appendChild(form);

	// lblEmptyFor (wrapping inp2) precedes lblWrap1 (wrapping inp1) in tree
	// order, so inp2 is the first element with id="dup" and receives the for=
	// labels (while empty for="" does not associate inp2 with lblEmptyFor).
	assert.deepEqual(
		inp1.labels.map((l) => l.nodeId),
		[lblWrap1.nodeId],
	);
	assert.deepEqual(
		inp2.labels.map((l) => l.nodeId),
		[lblForDup1.nodeId, lblForDup2.nodeId],
	);
	assert.deepEqual(
		inpNoId.labels.map((l) => l.nodeId),
		[lblWrapNoId.nodeId],
	);
});
