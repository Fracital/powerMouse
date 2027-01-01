import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadMdnHtml() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { serializeFormSubmission } from './src/vdom/mdnHtmlElements.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('serializeFormSubmission: text/plain POST appends trailing CRLF to every entry', async () => {
	const { serializeFormSubmission, VirtualDocument } = await loadMdnHtml();
	const doc = new VirtualDocument('https://app.example/form');

	const singleForm = doc.createElement('form');
	singleForm.setAttribute('action', 'https://app.example/submit');
	singleForm.setAttribute('method', 'post');
	singleForm.setAttribute('enctype', 'text/plain');
	const input1 = doc.createElement('input');
	input1.setAttribute('name', 'k');
	input1.setAttribute('value', 'v');
	singleForm.appendChild(input1);

	const single = serializeFormSubmission(singleForm);
	assert.equal(single.body, 'k=v\r\n');
	assert.equal(single.contentType, 'text/plain');

	const multiForm = doc.createElement('form');
	multiForm.setAttribute('action', 'https://app.example/submit');
	multiForm.setAttribute('method', 'post');
	multiForm.setAttribute('enctype', 'text/plain');
	const a = doc.createElement('input');
	a.setAttribute('name', 'a');
	a.setAttribute('value', '1');
	const b = doc.createElement('input');
	b.setAttribute('name', 'b');
	b.setAttribute('value', '2');
	multiForm.appendChild(a);
	multiForm.appendChild(b);

	const multi = serializeFormSubmission(multiForm);
	assert.equal(multi.body, 'a=1\r\nb=2\r\n');

	const emptyForm = doc.createElement('form');
	emptyForm.setAttribute('action', 'https://app.example/submit');
	emptyForm.setAttribute('method', 'post');
	emptyForm.setAttribute('enctype', 'text/plain');
	assert.equal(serializeFormSubmission(emptyForm).body, '');
});
