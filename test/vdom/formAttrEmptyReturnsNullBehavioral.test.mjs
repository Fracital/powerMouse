import assert from 'node:assert/strict';
import test from 'node:test';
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
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('resolveFormOwner returns null for empty and missing form attributes per WHATWG HTML 4.10.17.3', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const root = el('div');
	doc.appendChild(root);

	const form = el('form');
	form.setAttribute('id', 'myform');
	root.appendChild(form);

	const insideNormal = el('input');
	const insideEmpty = el('input');
	insideEmpty.setAttribute('form', '');
	const insideMissing = el('input');
	insideMissing.setAttribute('form', 'missing');
	const insideBtnEmpty = el('button');
	insideBtnEmpty.setAttribute('form', '');

	form.appendChild(insideNormal);
	form.appendChild(insideEmpty);
	form.appendChild(insideMissing);
	form.appendChild(insideBtnEmpty);

	const outsideValid = el('input');
	outsideValid.setAttribute('form', 'myform');
	root.appendChild(outsideValid);

	assert.equal(insideNormal.form, form);
	assert.equal(insideEmpty.form, null);
	assert.equal(insideMissing.form, null);
	assert.equal(insideBtnEmpty.form, null);
	assert.equal(outsideValid.form, form);
	assert.equal(form.elements.length, 2);
});
