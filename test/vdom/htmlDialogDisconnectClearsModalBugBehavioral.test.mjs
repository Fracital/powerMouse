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

test('removing an open modal dialog clears modal state while keeping open attribute', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const root = doc.createElement('html');
	doc.appendChild(root);

	const dialog = createHtmlElementForTag(doc, 'dialog');
	root.appendChild(dialog);
	dialog.showModal();
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, true);

	// Disconnecting clears modal state while keeping the open attribute.
	root.removeChild(dialog);
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, false);

	// Re-inserting leaves it open as a non-modal dialog, so show() does not throw.
	root.appendChild(dialog);
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, false);
	assert.doesNotThrow(() => dialog.show());
});
