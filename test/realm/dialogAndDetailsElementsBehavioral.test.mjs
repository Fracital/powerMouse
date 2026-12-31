import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				createHtmlElementForTag,
				setDocumentDialogModalHook,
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

const { VirtualDocument, createHtmlElementForTag, setDocumentDialogModalHook } =
	mod;

describe('src/vdom/mdnHtmlElements.ts dialog and details behavioral', () => {
	test('VirtualHTMLDialogElement handles show, showModal, InvalidStateError, requestClose, and close', () => {
		const doc = new VirtualDocument();
		const modalEvents = [];
		setDocumentDialogModalHook(doc, (el, open) => modalEvents.push([el, open]));

		const dialog = createHtmlElementForTag(doc, 'dialog');
		let closeCount = 0;
		dialog.addEventListener('close', () => {
			closeCount += 1;
		});

		dialog.show();
		assert.equal(dialog.open, true);
		assert.equal(dialog._isModalOpen, false);
		assert.throws(
			() => dialog.showModal(),
			(err) => err.name === 'InvalidStateError',
		);

		dialog.close('ok');
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'ok');
		assert.equal(closeCount, 1);

		dialog.showModal();
		assert.equal(dialog.open, true);
		assert.equal(dialog._isModalOpen, true);
		assert.deepEqual(modalEvents, [[dialog, true]]);

		const cancelOnce = (ev) => {
			ev.preventDefault();
			dialog.removeEventListener('cancel', cancelOnce);
		};
		dialog.addEventListener('cancel', cancelOnce);
		dialog.requestClose('cancelled');
		assert.equal(dialog.open, true);
		assert.equal(dialog.returnValue, 'ok');

		dialog.requestClose('done');
		assert.equal(dialog.open, false);
		assert.equal(dialog.returnValue, 'done');
		assert.equal(closeCount, 2);
		assert.deepEqual(modalEvents, [
			[dialog, true],
			[dialog, false],
		]);
	});

	test('VirtualHTMLDetailsElement fires toggle once per transition and closes named group siblings', () => {
		const doc = new VirtualDocument();
		const container = createHtmlElementForTag(doc, 'div');
		doc.appendChild(container);

		const a = createHtmlElementForTag(doc, 'details');
		a.name = 'faq';
		const b = createHtmlElementForTag(doc, 'details');
		b.name = 'faq';
		container.appendChild(a);
		container.appendChild(b);

		const aToggles = [];
		a.addEventListener('toggle', (ev) =>
			aToggles.push([ev.oldState, ev.newState]),
		);

		a.open = true;
		assert.equal(a.open, true);
		assert.deepEqual(aToggles, [['closed', 'open']]);

		b.open = true;
		assert.equal(b.open, true);
		assert.equal(a.open, false);
		assert.deepEqual(aToggles, [
			['closed', 'open'],
			['open', 'closed'],
		]);
	});
});
