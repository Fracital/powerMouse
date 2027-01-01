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

test('focus ignores detached and disabled elements', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const root = doc.createElement('html');
	doc.appendChild(root);

	// Detached element cannot receive focus.
	const detached = createHtmlElementForTag(doc, 'input');
	detached.focus();
	assert.notEqual(doc.activeElement, detached);
	assert.equal(detached.matches(':focus'), false);

	// Disabled connected element cannot receive focus.
	const disabled = createHtmlElementForTag(doc, 'input');
	disabled.disabled = true;
	root.appendChild(disabled);
	disabled.focus();
	assert.notEqual(doc.activeElement, disabled);
	assert.equal(disabled.matches(':focus'), false);

	// Enabled connected element receives focus normally.
	const enabled = createHtmlElementForTag(doc, 'input');
	root.appendChild(enabled);
	enabled.focus();
	assert.equal(doc.activeElement, enabled);
	assert.equal(enabled.matches(':focus'), true);
});
