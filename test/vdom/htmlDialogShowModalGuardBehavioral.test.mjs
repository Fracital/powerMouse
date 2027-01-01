import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const vdomEntry = path.resolve('src/vdom/VirtualDOM.ts');
	const htmlEntry = path.resolve('src/vdom/mdnHtmlElements.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(vdomEntry)};\nexport { createHtmlElementForTag } from ${JSON.stringify(htmlEntry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLDialogElement.show() modal guard', () => {
	it('throws InvalidStateError when show() is called on an open modal dialog', async () => {
		const { VirtualDocument, createHtmlElementForTag } = await loadModules();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		const dialog = createHtmlElementForTag(doc, 'dialog');

		dialog.showModal();
		assert.equal(dialog.open, true);
		assert.throws(
			() => dialog.show(),
			(err) => err.name === 'InvalidStateError',
		);

		dialog.close('ok');
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'ok');

		// Non-modal show() is idempotent and showModal() throws while non-modal open.
		dialog.show();
		assert.equal(dialog.open, true);
		dialog.show();
		assert.throws(
			() => dialog.showModal(),
			(err) => err.name === 'InvalidStateError',
		);
	});
});
