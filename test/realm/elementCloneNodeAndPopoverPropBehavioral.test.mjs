import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement cloneNode and popover property behavioral', () => {
	test('cloneNode flushes dirty style, copies live control state, and clones only clonable shadow roots', () => {
		const doc = new VirtualDocument();
		const input = doc.createElement('input');
		input.style.setProperty('color', 'blue');
		input.value = 'dirty-val';
		input.checked = true;

		const clonedInput = input.cloneNode(false);
		assert.equal(clonedInput.getAttribute('style'), 'color: blue;');
		assert.equal(clonedInput.value, 'dirty-val');
		assert.equal(clonedInput.checked, true);

		const clonableHost = doc.createElement('div');
		const srOpen = clonableHost.attachShadow({
			mode: 'open',
			clonable: true,
			delegatesFocus: true,
			slotAssignment: 'manual',
		});
		const srChild = doc.createElement('span');
		srChild.textContent = 'inside';
		srOpen.appendChild(srChild);

		const deepClonable = clonableHost.cloneNode(true);
		assert.ok(deepClonable.shadowRoot);
		assert.equal(deepClonable.shadowRoot.clonable, true);
		assert.equal(deepClonable.shadowRoot.delegatesFocus, true);
		assert.equal(deepClonable.shadowRoot.slotAssignment, 'manual');
		assert.equal(deepClonable.shadowRoot.textContent, 'inside');

		const nonClonableHost = doc.createElement('div');
		nonClonableHost.attachShadow({ mode: 'open', clonable: false });
		assert.equal(nonClonableHost.cloneNode(true).shadowRoot, null);
	});

	test('popover property normalizes states and hides open popover on null or state change', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		doc.appendChild(el);

		assert.equal(el.popover, null);
		el.popover = '';
		assert.equal(el.popover, 'auto');
		el.popover = 'AUTO';
		assert.equal(el.popover, 'auto');
		el.popover = 'anything-else';
		assert.equal(el.popover, 'manual');

		el.showPopover();
		assert.equal(el.matches(':popover-open'), true);

		// Switching from manual to auto hides the open popover.
		el.popover = 'auto';
		assert.equal(el.matches(':popover-open'), false);

		el.showPopover();
		assert.equal(el.matches(':popover-open'), true);
		el.popover = null;
		assert.equal(el.popover, null);
		assert.equal(el.hasAttribute('popover'), false);
		assert.equal(el.matches(':popover-open'), false);
	});
});
