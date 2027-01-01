import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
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

test(':default matches default submit button, checked checkbox/radio, and selected option', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;

	const form = createHtmlElementForTag(doc, 'form');
	const reset = createHtmlElementForTag(doc, 'button');
	reset.setAttribute('type', 'reset');
	const submit1 = createHtmlElementForTag(doc, 'button');
	const submit2 = createHtmlElementForTag(doc, 'input');
	submit2.setAttribute('type', 'submit');
	const cb = createHtmlElementForTag(doc, 'input');
	cb.setAttribute('type', 'checkbox');
	cb.setAttribute('checked', '');
	const cbUnchecked = createHtmlElementForTag(doc, 'input');
	cbUnchecked.setAttribute('type', 'checkbox');
	const select = createHtmlElementForTag(doc, 'select');
	const opt1 = createHtmlElementForTag(doc, 'option');
	const opt2 = createHtmlElementForTag(doc, 'option');
	opt2.setAttribute('selected', '');
	select.appendChild(opt1);
	select.appendChild(opt2);

	form.appendChild(reset);
	form.appendChild(submit1);
	form.appendChild(submit2);
	form.appendChild(cb);
	form.appendChild(cbUnchecked);
	form.appendChild(select);
	doc.appendChild(form);

	assert.equal(reset.matches(':default'), false);
	assert.equal(submit1.matches(':default'), true);
	assert.equal(submit2.matches(':default'), false);
	assert.equal(cb.matches(':default'), true);
	assert.equal(cbUnchecked.matches(':default'), false);
	assert.equal(opt1.matches(':default'), false);
	assert.equal(opt2.matches(':default'), true);

	// Toggling live .checked does not change :default (it reflects the default checked attribute).
	cb.checked = false;
	assert.equal(cb.matches(':default'), true);
});
