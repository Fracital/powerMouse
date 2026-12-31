import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualEvent,
				registerOpenModalDialog,
				unregisterOpenModalDialog,
			} from './src/vdom/VirtualDOM.ts';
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

const {
	VirtualDocument,
	VirtualEvent,
	registerOpenModalDialog,
	unregisterOpenModalDialog,
} = mod;

describe('src/vdom/VirtualDOM.ts _onDefaultEventAction behavioral', () => {
	test('toggles <details> only for first <summary> and invokes popovertarget actions', () => {
		const doc = new VirtualDocument();
		const details = doc.createElement('details');
		const s1 = doc.createElement('summary');
		const label = doc.createElement('span');
		s1.appendChild(label);
		const s2 = doc.createElement('summary');
		details.appendChild(s1);
		details.appendChild(s2);
		doc.appendChild(details);

		label.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(details.hasAttribute('open'), true);
		s2.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(details.hasAttribute('open'), true);
		s1.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(details.hasAttribute('open'), false);

		const pop = doc.createElement('div');
		pop.id = 'menu';
		pop.setAttribute('popover', 'auto');
		const btnShow = doc.createElement('button');
		btnShow.setAttribute('popovertarget', 'menu');
		btnShow.setAttribute('popovertargetaction', 'show');
		const btnHide = doc.createElement('button');
		btnHide.setAttribute('popovertarget', 'menu');
		btnHide.setAttribute('popovertargetaction', 'hide');
		const btnDisabled = doc.createElement('button');
		btnDisabled.setAttribute('popovertarget', 'menu');
		btnDisabled.setAttribute('disabled', '');
		doc.appendChild(pop);
		doc.appendChild(btnShow);
		doc.appendChild(btnHide);
		doc.appendChild(btnDisabled);

		btnDisabled.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(pop.matches(':popover-open'), false);

		btnShow.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(pop.matches(':popover-open'), true);

		btnHide.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(pop.matches(':popover-open'), false);

		// Clicking outside light-dismisses an open auto popover.
		btnShow.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(pop.matches(':popover-open'), true);
		details.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
		assert.equal(pop.matches(':popover-open'), false);
	});

	test('Escape dismisses top auto popover before canceling top modal dialog', () => {
		const doc = new VirtualDocument();
		const dialog = doc.createElement('dialog');
		dialog.setAttribute('open', '');
		const pop = doc.createElement('div');
		pop.setAttribute('popover', 'auto');
		doc.appendChild(dialog);
		doc.appendChild(pop);

		registerOpenModalDialog(doc, dialog);
		pop.showPopover();

		let cancelCount = 0;
		dialog.addEventListener('cancel', () => {
			cancelCount += 1;
		});

		const esc1 = new VirtualEvent('keydown', { bubbles: true });
		esc1.key = 'Escape';
		dialog.dispatchEvent(esc1);
		assert.equal(pop.matches(':popover-open'), false);
		assert.equal(dialog.hasAttribute('open'), true);
		assert.equal(cancelCount, 0);

		const esc2 = new VirtualEvent('keydown', { bubbles: true });
		esc2.key = 'Escape';
		dialog.dispatchEvent(esc2);
		assert.equal(cancelCount, 1);
		assert.equal(dialog.hasAttribute('open'), false);
		unregisterOpenModalDialog(doc, dialog);
	});
});
