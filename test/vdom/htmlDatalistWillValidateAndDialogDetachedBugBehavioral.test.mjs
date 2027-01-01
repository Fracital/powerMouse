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
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('controls inside datalist are barred from validation and detached dialog.showModal throws', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const root = doc.createElement('html');
	doc.appendChild(root);

	const datalist = createHtmlElementForTag(doc, 'datalist');
	const inp = createHtmlElementForTag(doc, 'input');
	inp.required = true;
	const sel = createHtmlElementForTag(doc, 'select');
	sel.required = true;
	const ta = createHtmlElementForTag(doc, 'textarea');
	ta.required = true;
	const btn = createHtmlElementForTag(doc, 'button');
	datalist.appendChild(inp);
	datalist.appendChild(sel);
	datalist.appendChild(ta);
	datalist.appendChild(btn);
	root.appendChild(datalist);

	assert.equal(inp.willValidate, false);
	assert.equal(inp.checkValidity(), true);
	assert.equal(sel.willValidate, false);
	assert.equal(ta.willValidate, false);
	assert.equal(btn.willValidate, false);

	// Detached dialog.showModal() throws InvalidStateError.
	const detached = createHtmlElementForTag(doc, 'dialog');
	assert.throws(
		() => detached.showModal(),
		(err) => err.name === 'InvalidStateError',
	);
	assert.equal(detached.open, false);

	// Connected dialog.showModal() still works.
	root.appendChild(detached);
	detached.showModal();
	assert.equal(detached.open, true);
	assert.equal(detached._isModalOpen, true);
});
