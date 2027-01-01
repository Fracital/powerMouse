import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag, VirtualHTMLFieldSetElement, VirtualHTMLOutputElement } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('fieldset.elements lists descendant listed form controls and output uses VirtualHTMLOutputElement', async () => {
	const {
		VirtualDocument,
		createHtmlElementForTag,
		VirtualHTMLFieldSetElement,
		VirtualHTMLOutputElement,
	} = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const form = make('form');
	const fs = make('fieldset');
	assert.equal(fs instanceof VirtualHTMLFieldSetElement, true);
	assert.equal(fs.type, 'fieldset');
	assert.equal(fs.willValidate, false);
	assert.equal(fs.validity.valid, true);
	assert.equal(fs.checkValidity(), true);
	assert.equal(fs.reportValidity(), true);
	fs.setCustomValidity('note');
	assert.equal(fs.validationMessage, 'note');
	fs.setCustomValidity('');

	const legend = make('legend');
	const input = make('input');
	const select = make('select');
	const wrap = make('div');
	const output = make('output');
	const button = make('button');
	const span = make('span');

	assert.equal(output instanceof VirtualHTMLOutputElement, true);
	assert.equal(output.type, 'output');
	assert.equal(output.willValidate, false);
	output.defaultValue = 'init';
	assert.equal(output.value, 'init');
	output.value = '42';
	assert.equal(output.value, '42');
	assert.equal(output.defaultValue, 'init');

	wrap.appendChild(output);
	wrap.appendChild(button);
	wrap.appendChild(span);
	fs.appendChild(legend);
	fs.appendChild(input);
	fs.appendChild(select);
	fs.appendChild(wrap);
	form.appendChild(fs);

	assert.equal(fs.form, form);
	assert.equal(output.form, form);
	assert.equal(fs.elements.length, 4);
	assert.deepEqual([...fs.elements], [input, select, output, button]);
});
