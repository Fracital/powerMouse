import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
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
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLSlotElement flatten and shadow rules behavioral', () => {
	test('routes automatic matches to the first slot of a name and flattens fallback/nested slots', () => {
		const doc = new VirtualDocument();
		const host = createHtmlElementForTag(doc, 'div');
		const sr = host.attachShadow({ mode: 'open' });

		const item = createHtmlElementForTag(doc, 'p');
		item.setAttribute('slot', 'x');
		const txt = doc.createTextNode('bare');
		host.appendChild(item);
		host.appendChild(txt);

		const slot1 = createHtmlElementForTag(doc, 'slot');
		slot1.name = 'x';
		const slot2 = createHtmlElementForTag(doc, 'slot');
		slot2.name = 'x';
		const fallback = createHtmlElementForTag(doc, 'em');
		slot2.appendChild(fallback);

		const outerSlot = createHtmlElementForTag(doc, 'slot');
		const innerSlot = createHtmlElementForTag(doc, 'slot');
		const innerFallback = createHtmlElementForTag(doc, 'b');
		innerSlot.appendChild(innerFallback);
		outerSlot.appendChild(innerSlot);

		sr.appendChild(slot1);
		sr.appendChild(slot2);
		sr.appendChild(outerSlot);

		assert.deepEqual(slot1.assignedNodes(), [item]);
		assert.deepEqual(slot1.assignedElements(), [item]);
		assert.deepEqual(slot2.assignedNodes(), []);
		assert.deepEqual(slot2.assignedNodes({ flatten: true }), [fallback]);
		assert.deepEqual(outerSlot.assignedNodes(), [txt]);
		assert.deepEqual(outerSlot.assignedElements(), []);
	});

	test('respects manual slotAssignment and filters manual nodes to direct host children', () => {
		const doc = new VirtualDocument();
		const host = createHtmlElementForTag(doc, 'div');
		const sr = host.attachShadow({ mode: 'open', slotAssignment: 'manual' });
		const slot = createHtmlElementForTag(doc, 'slot');
		sr.appendChild(slot);

		const child = createHtmlElementForTag(doc, 'span');
		const outsider = createHtmlElementForTag(doc, 'span');
		const comment = doc.createComment('ignored');
		host.appendChild(child);

		// Automatic matching is disabled under manual slotAssignment.
		assert.deepEqual(slot.assignedNodes(), []);

		// Only Element/Text direct children of host are returned.
		slot.assign(child, outsider, comment);
		assert.deepEqual(slot.assignedNodes(), [child]);
		assert.deepEqual(slot.assignedElements(), [child]);
	});
});
