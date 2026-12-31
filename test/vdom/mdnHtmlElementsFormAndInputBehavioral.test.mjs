import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLFormElement normalizes method/enctype, exposes elements, and resets controls', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 600);
	const input = createHtmlElementForTag(doc, 'input', 601);
	input.name = 'user';
	input.defaultValue = 'alice';
	form.appendChild(input);

	assert.equal(form.method, 'get');
	form.method = 'POST';
	assert.equal(form.method, 'post');
	form.method = 'dialog';
	assert.equal(form.method, 'dialog');
	form.method = 'put';
	assert.equal(form.method, 'get');

	assert.equal(form.enctype, 'application/x-www-form-urlencoded');
	form.encoding = 'MULTIPART/FORM-DATA';
	assert.equal(form.enctype, 'multipart/form-data');
	form.enctype = 'invalid/type';
	assert.equal(form.enctype, 'application/x-www-form-urlencoded');

	assert.equal(form.noValidate, false);
	form.noValidate = true;
	assert.equal(form.noValidate, true);

	assert.equal(form.elements.length, 1);
	assert.equal(form.length, 1);
	assert.equal(form.elements[0], input);

	input.value = 'bob';
	assert.equal(input.value, 'bob');
	form.reset();
	assert.equal(input.value, 'alice');
});

test('VirtualHTMLInputElement manages type normalization, checked/defaultChecked, and disabled state', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const cb = createHtmlElementForTag(doc, 'input', 610);

	assert.equal(cb.type, 'text');
	cb.type = 'CHECKBOX';
	assert.equal(cb.type, 'checkbox');
	cb.defaultChecked = true;
	assert.equal(cb.checked, true);

	cb.checked = false;
	assert.equal(cb.checked, false);
	assert.equal(cb.defaultChecked, true);

	cb.disabled = true;
	assert.equal(cb.disabled, true);
	cb.disabled = false;
	assert.equal(cb.disabled, false);
});
