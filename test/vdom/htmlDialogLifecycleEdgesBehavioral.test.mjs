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

test('VirtualHTMLDialogElement show, showModal, close, and requestClose lifecycle', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument('https://a.test/');
	const root = doc.createElement('html');
	doc.appendChild(root);

	const dialog = createHtmlElementForTag(doc, 'dialog');
	root.appendChild(dialog);

	let closeCount = 0;
	dialog.addEventListener('close', (ev) => {
		closeCount++;
		assert.equal(ev.bubbles, false);
		assert.equal(ev.cancelable, false);
	});

	// close() on an already closed dialog is a no-op.
	dialog.close('ignored');
	assert.equal(dialog.returnValue, '');
	assert.equal(closeCount, 0);

	// Non-modal show() blocks showModal() with InvalidStateError.
	dialog.show();
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, false);
	assert.throws(
		() => dialog.showModal(),
		(err) => err.name === 'InvalidStateError',
	);
	dialog.close('done-nonmodal');
	assert.equal(dialog.open, false);
	assert.equal(dialog.returnValue, 'done-nonmodal');
	assert.equal(closeCount, 1);

	// Modal showModal() is idempotent and blocks non-modal show().
	dialog.showModal();
	assert.equal(dialog.open, true);
	assert.equal(dialog._isModalOpen, true);
	assert.doesNotThrow(() => dialog.showModal());
	assert.throws(
		() => dialog.show(),
		(err) => err.name === 'InvalidStateError',
	);

	// requestClose() respects cancel event preventDefault().
	let cancelCount = 0;
	const preventCancel = (ev) => {
		cancelCount++;
		assert.equal(ev.bubbles, false);
		assert.equal(ev.cancelable, true);
		ev.preventDefault();
	};
	dialog.addEventListener('cancel', preventCancel);
	dialog.requestClose('blocked');
	assert.equal(cancelCount, 1);
	assert.equal(dialog.open, true);
	assert.equal(dialog.returnValue, 'done-nonmodal');

	// Without preventDefault(), requestClose() closes and sets returnValue.
	dialog.removeEventListener('cancel', preventCancel);
	dialog.requestClose('accepted');
	assert.equal(dialog.open, false);
	assert.equal(dialog._isModalOpen, false);
	assert.equal(dialog.returnValue, 'accepted');
	assert.equal(closeCount, 2);
});
