import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export {
				createHtmlElementForTag,
				getActiveVirtualElement,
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

const { VirtualDocument, createHtmlElementForTag, getActiveVirtualElement } =
	mod;

describe('src/vdom/VirtualDOM.ts and mdnHtmlElements.ts text/comment siblings and activeElement behavioral', () => {
	test('VirtualText and VirtualComment resolve element siblings, coerce nodeValue, and clone', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const first = doc.createElement('b');
		const text = doc.createTextNode('mid');
		const comment = doc.createComment('note');
		const last = doc.createElement('i');

		parent.appendChild(first);
		parent.appendChild(text);
		parent.appendChild(comment);
		parent.appendChild(last);

		assert.equal(text.previousElementSibling, first);
		assert.equal(text.nextElementSibling, last);
		assert.equal(comment.previousElementSibling, first);
		assert.equal(comment.nextElementSibling, last);
		assert.equal(text.assignedSlot, null);

		text.nodeValue = null;
		assert.equal(text.data, '');
		comment.nodeValue = 42;
		assert.equal(comment.data, '42');

		const textClone = text.cloneNode();
		const commentClone = comment.cloneNode();
		assert.notEqual(textClone, text);
		assert.equal(textClone.data, '');
		assert.notEqual(commentClone, comment);
		assert.equal(commentClone.data, '42');
	});

	test('getActiveVirtualElement tracks SVG focus and blur transitions', () => {
		const doc = new VirtualDocument();
		assert.equal(getActiveVirtualElement(doc), null);

		const rect = createHtmlElementForTag(doc, 'rect');
		rect.focus();
		assert.equal(getActiveVirtualElement(doc), rect);

		rect.blur();
		assert.equal(getActiveVirtualElement(doc), null);
	});
});
