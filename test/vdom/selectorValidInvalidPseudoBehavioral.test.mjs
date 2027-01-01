import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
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
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test(':valid and :invalid match form controls, fieldset, and form without firing invalid events', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const form = el('form');
	const fieldset = el('fieldset');
	const input = el('input');
	input.required = true;
	const div = el('div');

	let invalidEvents = 0;
	input.addEventListener('invalid', () => invalidEvents++);

	fieldset.appendChild(input);
	form.appendChild(fieldset);
	form.appendChild(div);
	doc.appendChild(form);

	assert.equal(input.matches(':invalid'), true);
	assert.equal(input.matches(':valid'), false);
	assert.equal(fieldset.matches(':invalid'), true);
	assert.equal(fieldset.matches(':valid'), false);
	assert.equal(form.matches(':invalid'), true);
	assert.equal(form.matches(':valid'), false);
	assert.equal(div.matches(':valid'), false);
	assert.equal(div.matches(':invalid'), false);
	assert.equal(invalidEvents, 0);

	input.value = 'ok';
	assert.equal(input.matches(':valid'), true);
	assert.equal(input.matches(':invalid'), false);
	assert.equal(fieldset.matches(':valid'), true);
	assert.equal(fieldset.matches(':invalid'), false);
	assert.equal(form.matches(':valid'), true);
	assert.equal(form.matches(':invalid'), false);
	assert.equal(invalidEvents, 0);
});
