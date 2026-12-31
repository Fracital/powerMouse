import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				createHtmlElementForTag,
				setDocumentFormSubmitHook,
			} from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, createHtmlElementForTag, setDocumentFormSubmitHook } =
	mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLFormElement submit behavioral', () => {
	test('requestSubmit validates submitter ownership/type, honors cancel, and fires submit hook', () => {
		const doc = new VirtualDocument();
		const submitted = [];
		setDocumentFormSubmitHook(doc, (form, sub) => submitted.push([form, sub]));

		const form = createHtmlElementForTag(doc, 'form');
		const input = createHtmlElementForTag(doc, 'input');
		const btn = createHtmlElementForTag(doc, 'button');
		btn.type = 'submit';
		const foreignBtn = createHtmlElementForTag(doc, 'button');
		foreignBtn.type = 'submit';
		form.appendChild(input);
		form.appendChild(btn);

		assert.throws(() => form.requestSubmit(input), TypeError);
		assert.throws(
			() => form.requestSubmit(foreignBtn),
			(err) => err.name === 'NotFoundError',
		);

		const cancelOnce = (ev) => {
			ev.preventDefault();
			form.removeEventListener('submit', cancelOnce);
		};
		form.addEventListener('submit', cancelOnce);
		form.requestSubmit(btn);
		assert.equal(submitted.length, 0);

		form.requestSubmit(btn);
		assert.equal(submitted.length, 1);
		assert.equal(submitted[0][0], form);
		assert.equal(submitted[0][1], btn);
		assert.equal(form._submissionCount, 1);
	});

	test('method=dialog closes ancestor dialog with submitter value', () => {
		const doc = new VirtualDocument();
		const dialog = createHtmlElementForTag(doc, 'dialog');
		const form = createHtmlElementForTag(doc, 'form');
		form.method = 'dialog';
		const okBtn = createHtmlElementForTag(doc, 'button');
		okBtn.type = 'submit';
		okBtn.value = 'confirmed';
		form.appendChild(okBtn);
		dialog.appendChild(form);

		dialog.show();
		assert.equal(dialog.open, true);
		form.requestSubmit(okBtn);
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'confirmed');
	});
});
