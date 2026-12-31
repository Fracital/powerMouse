import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				VirtualFileList,
				createHtmlElementForTag,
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

const { VirtualDocument, VirtualFileList, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualFileList and VirtualHTMLSlotElement behavioral', () => {
	test('VirtualFileList handles length, item bounds, and iteration', () => {
		const f1 = { name: 'a.txt', size: 1, type: 'text/plain', lastModified: 10 };
		const f2 = { name: 'b.txt', size: 2, type: 'text/plain', lastModified: 20 };
		const list = new VirtualFileList([f1, f2]);

		assert.equal(list.length, 2);
		assert.equal(list.item(0), f1);
		assert.equal(list.item(1.9), f2);
		assert.equal(list.item(-1), null);
		assert.equal(list.item(NaN), null);
		assert.equal(list.item(5), null);
		assert.deepEqual(Array.from(list), [f1, f2]);
	});

	test('VirtualHTMLSlotElement reflects name, deduplicates manual assign(), and dispatches slotchange', async () => {
		const doc = new VirtualDocument();
		const slot = createHtmlElementForTag(doc, 'slot');
		const span = createHtmlElementForTag(doc, 'span');
		const text = doc.createTextNode('hi');

		slot.name = 'header';
		assert.equal(slot.name, 'header');
		assert.equal(slot.getAttribute('name'), 'header');

		let changes = 0;
		slot.addEventListener('slotchange', () => {
			changes += 1;
		});

		slot.assign(span, span, text);
		assert.equal(slot._hasManualAssignedNode(span), true);
		assert.equal(slot._hasManualAssignedNode(text), true);
		assert.deepEqual(slot.assignedNodes(), [span, text]);

		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(changes, 1);

		slot.assign(span, text);
		await new Promise((resolve) => queueMicrotask(resolve));
		assert.equal(changes, 1);
	});
});
