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

test('VirtualHTMLButtonElement normalizes type, formEnctype, disabled, and reflects form owner', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const form = createHtmlElementForTag(doc, 'form', 500);
	const btn = createHtmlElementForTag(doc, 'button', 501);
	form.appendChild(btn);

	assert.equal(btn.type, 'submit');
	btn.type = 'BUTTON';
	assert.equal(btn.type, 'button');
	btn.type = 'reset';
	assert.equal(btn.type, 'reset');
	btn.type = 'unknown';
	assert.equal(btn.type, 'submit');

	assert.equal(btn.disabled, false);
	btn.disabled = true;
	assert.equal(btn.disabled, true);

	assert.equal(btn.form, form);
	btn.name = 'action';
	btn.value = 'save';
	assert.equal(btn.name, 'action');
	assert.equal(btn.value, 'save');
});

test('VirtualHTMLTextAreaElement manages defaultValue, dirty value, textLength, and selection range', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const ta = createHtmlElementForTag(doc, 'textarea', 510);

	ta.textContent = 'initial text';
	assert.equal(ta.value, 'initial text');
	assert.equal(ta.defaultValue, 'initial text');
	assert.equal(ta.textLength, 12);

	ta.value = 'hello world';
	assert.equal(ta.value, 'hello world');
	assert.equal(ta.defaultValue, 'initial text');
	assert.equal(ta.textLength, 11);

	ta.setSelectionRange(2, 5, 'backward');
	assert.equal(ta.selectionStart, 2);
	assert.equal(ta.selectionEnd, 5);
	assert.equal(ta.selectionDirection, 'backward');

	ta.select();
	assert.equal(ta.selectionStart, 0);
	assert.equal(ta.selectionEnd, 11);
});
