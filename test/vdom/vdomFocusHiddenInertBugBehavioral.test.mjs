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

test('focus rejects type=hidden, hidden attribute, and inert subtree while keeping legend input focusable', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const root = doc.createElement('html');
	doc.appendChild(root);

	const hidType = createHtmlElementForTag(doc, 'input');
	hidType.setAttribute('type', 'hidden');
	root.appendChild(hidType);
	hidType.focus();
	assert.notEqual(doc.activeElement, hidType);
	assert.equal(hidType.matches(':focus'), false);

	const hidAttr = createHtmlElementForTag(doc, 'input');
	hidAttr.setAttribute('hidden', '');
	root.appendChild(hidAttr);
	hidAttr.focus();
	assert.notEqual(doc.activeElement, hidAttr);
	assert.equal(hidAttr.matches(':focus'), false);

	const inertDiv = createHtmlElementForTag(doc, 'div');
	inertDiv.setAttribute('inert', '');
	const inertInp = createHtmlElementForTag(doc, 'input');
	inertDiv.appendChild(inertInp);
	root.appendChild(inertDiv);
	inertInp.focus();
	assert.notEqual(doc.activeElement, inertInp);
	assert.equal(inertInp.matches(':focus'), false);

	// Input inside the first <legend> of a disabled <fieldset> remains focusable.
	const fs = createHtmlElementForTag(doc, 'fieldset');
	fs.setAttribute('disabled', '');
	const legend = createHtmlElementForTag(doc, 'legend');
	const legendInp = createHtmlElementForTag(doc, 'input');
	legend.appendChild(legendInp);
	fs.appendChild(legend);
	root.appendChild(fs);
	legendInp.focus();
	assert.equal(doc.activeElement, legendInp);
	assert.equal(legendInp.matches(':focus'), true);
});
