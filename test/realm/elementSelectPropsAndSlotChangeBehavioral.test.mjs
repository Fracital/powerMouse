import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				scheduleSlotChangeEvent,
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

const { VirtualDocument, scheduleSlotChangeEvent } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement select props and scheduleSlotChangeEvent behavioral', () => {
	test('manages options and selectedIndex on bare <select> and ignores non-select elements', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		assert.deepEqual(div.options, []);
		assert.equal(div.selectedIndex, -1);
		div.selectedIndex = 0;
		assert.equal(div.selectedIndex, -1);

		const sel = doc.createElement('select');
		assert.equal(sel.selectedIndex, -1);

		const opt1 = doc.createElement('option');
		const opt2 = doc.createElement('option');
		sel.appendChild(opt1);
		sel.appendChild(opt2);

		// Single select defaults to index 0 when nothing is explicitly selected.
		assert.equal(sel.options.length, 2);
		assert.equal(sel.selectedIndex, 0);

		sel.selectedIndex = 1.9;
		assert.equal(sel.selectedIndex, 1);
		assert.equal(opt1.selected, false);
		assert.equal(opt2.selected, true);

		sel.selectedIndex = -1;
		assert.equal(sel.selectedIndex, -1);
		assert.equal(opt2.selected, false);

		// Multiple select does not auto-select index 0.
		const multi = doc.createElement('select');
		multi.setAttribute('multiple', '');
		multi.appendChild(doc.createElement('option'));
		assert.equal(multi.selectedIndex, -1);
	});

	test('scheduleSlotChangeEvent coalesces repeated calls in the same microtask', async () => {
		const doc = new VirtualDocument();
		const slot = doc.createElement('slot');
		let count = 0;
		slot.addEventListener('slotchange', () => {
			count += 1;
		});

		scheduleSlotChangeEvent(slot);
		scheduleSlotChangeEvent(slot);
		scheduleSlotChangeEvent(slot);
		assert.equal(count, 0);

		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(count, 1);

		scheduleSlotChangeEvent(slot);
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(count, 2);
	});
});
