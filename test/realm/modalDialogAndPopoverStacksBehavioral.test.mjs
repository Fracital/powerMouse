import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				registerOpenModalDialog,
				unregisterOpenModalDialog,
				getTopOpenModalDialog,
				hideAllAutoPopovers,
				hideTopAutoPopover,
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
	registerOpenModalDialog,
	unregisterOpenModalDialog,
	getTopOpenModalDialog,
	hideAllAutoPopovers,
	hideTopAutoPopover,
} = mod;

describe('src/vdom/VirtualDOM.ts modal dialog and auto popover stack helpers behavioral', () => {
	test('register/unregister/getTopOpenModalDialog maintain LIFO order with re-promotion', () => {
		const doc = new VirtualDocument();
		const d1 = doc.createElement('dialog');
		const d2 = doc.createElement('dialog');
		const d3 = doc.createElement('dialog');

		assert.equal(getTopOpenModalDialog(doc), null);
		unregisterOpenModalDialog(doc, d1);

		registerOpenModalDialog(doc, d1);
		registerOpenModalDialog(doc, d2);
		registerOpenModalDialog(doc, d3);
		assert.equal(getTopOpenModalDialog(doc), d3);

		// Re-registering d1 promotes it to the top instead of duplicating it.
		registerOpenModalDialog(doc, d1);
		assert.equal(getTopOpenModalDialog(doc), d1);

		unregisterOpenModalDialog(doc, d1);
		assert.equal(getTopOpenModalDialog(doc), d3);

		unregisterOpenModalDialog(doc, d2);
		assert.equal(getTopOpenModalDialog(doc), d3);

		unregisterOpenModalDialog(doc, d3);
		assert.equal(getTopOpenModalDialog(doc), null);
	});

	test('hideTopAutoPopover and hideAllAutoPopovers handle empty stacks and ancestor retention', () => {
		const doc = new VirtualDocument();
		assert.equal(hideTopAutoPopover(doc), false);

		const p1 = doc.createElement('div');
		const p2 = doc.createElement('div');
		const insideP1 = doc.createElement('button');
		p1.setAttribute('popover', 'auto');
		p2.setAttribute('popover', 'auto');
		p1.appendChild(insideP1);
		p1.appendChild(p2);
		doc.appendChild(p1);

		p1.showPopover();
		p2.showPopover();
		assert.equal(p1.matches(':popover-open'), true);
		assert.equal(p2.matches(':popover-open'), true);

		assert.equal(hideTopAutoPopover(doc), true);
		assert.equal(p2.matches(':popover-open'), false);
		assert.equal(p1.matches(':popover-open'), true);

		p2.showPopover();
		hideAllAutoPopovers(doc, insideP1);
		assert.equal(p1.matches(':popover-open'), true);
		assert.equal(p2.matches(':popover-open'), false);

		hideAllAutoPopovers(doc);
		assert.equal(p1.matches(':popover-open'), false);
		assert.equal(hideTopAutoPopover(doc), false);
	});
});
