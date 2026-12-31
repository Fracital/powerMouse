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

describe('src/vdom/VirtualDOM.ts slot assignment rules and DOMException fallback behavioral', () => {
	test('assignedSlot respects named vs manual mode, duplicate slots, text/comment slottables, and closed mode', () => {
		const doc = new VirtualDocument();

		// Named mode: duplicate slot names pick first slot; text goes to default; comment is null.
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const firstHeader = doc.createElement('slot');
		firstHeader.setAttribute('name', 'header');
		const secondHeader = doc.createElement('slot');
		secondHeader.setAttribute('name', 'header');
		const defaultSlot = doc.createElement('slot');
		sr.append(firstHeader, secondHeader, defaultSlot);

		const elHeader = doc.createElement('h1');
		elHeader.setAttribute('slot', 'header');
		const elDefault = doc.createElement('p');
		const textNode = doc.createTextNode('hi');
		const commentNode = doc.createComment('note');
		host.append(elHeader, elDefault, textNode, commentNode);

		assert.equal(elHeader.assignedSlot, firstHeader);
		assert.equal(elDefault.assignedSlot, defaultSlot);
		assert.equal(textNode.assignedSlot, defaultSlot);
		assert.equal(commentNode.assignedSlot, undefined);

		// Manual mode ignores slot attribute until explicitly assigned.
		const mHost = doc.createElement('div');
		const mSr = mHost.attachShadow({ mode: 'open', slotAssignment: 'manual' });
		const mSlot = doc.createElement('slot');
		mSlot.setAttribute('name', 'a');
		mSr.appendChild(mSlot);
		const mChild = doc.createElement('span');
		mChild.setAttribute('slot', 'a');
		mHost.appendChild(mChild);

		assert.equal(mChild.assignedSlot, null);
		const assigned = new Set([mChild]);
		mSlot._hasManualAssignedNode = (node) => assigned.has(node);
		assert.equal(mChild.assignedSlot, mSlot);

		// Closed shadow root hides assignedSlot.
		const cHost = doc.createElement('div');
		const cSr = cHost.attachShadow({ mode: 'closed' });
		const cSlot = doc.createElement('slot');
		cSr.appendChild(cSlot);
		const cChild = doc.createElement('span');
		cHost.appendChild(cChild);
		assert.equal(cChild.assignedSlot, null);
	});

	test('createDOMException falls back to Error with name when global DOMException is absent', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const orig = globalThis.DOMException;
		try {
			globalThis.DOMException = undefined;
			assert.throws(
				() => el.setAttribute('1bad', 'x'),
				(err) => err instanceof Error && err.name === 'InvalidCharacterError',
			);
		} finally {
			globalThis.DOMException = orig;
		}
	});
});
