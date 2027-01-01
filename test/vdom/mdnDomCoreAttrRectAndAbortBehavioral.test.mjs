import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export {
					VirtualAttr,
					VirtualNamedNodeMap,
					VirtualDOMRectReadOnly,
					VirtualAbortController,
					VirtualAbortSignal,
				} from './src/vdom/mdnDomCore.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	VirtualDocument,
	VirtualNamedNodeMap,
	VirtualDOMRectReadOnly,
	VirtualAbortController,
	VirtualAbortSignal,
} = await loadDomCore();

describe('mdnDomCore VirtualAttr, VirtualDOMRectReadOnly, and AbortSignal', () => {
	test('VirtualAttr reflects metadata and writes back live to ownerElement', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		el.setAttribute('data-role', 'panel');

		const map = new VirtualNamedNodeMap(el);
		const attr = map.getNamedItem('data-role');
		assert.equal(attr.name, 'data-role');
		assert.equal(attr.localName, 'data-role');
		assert.equal(attr.value, 'panel');
		assert.equal(attr.specified, true);
		assert.equal(attr.ownerElement, el);
		assert.equal(attr.nodeType, 2);

		attr.value = 'dialog';
		assert.equal(el.getAttribute('data-role'), 'dialog');
		assert.equal(attr.nodeValue, 'dialog');
	});

	test('VirtualDOMRectReadOnly handles negative dimensions, toJSON, and fromRect(undefined)', () => {
		const rect = new VirtualDOMRectReadOnly(10, 20, -5, -8);
		assert.equal(rect.left, 5);
		assert.equal(rect.right, 10);
		assert.equal(rect.top, 12);
		assert.equal(rect.bottom, 20);
		assert.deepEqual(rect.toJSON(), {
			x: 10,
			y: 20,
			width: -5,
			height: -8,
			top: 12,
			right: 10,
			bottom: 20,
			left: 5,
		});

		const empty = VirtualDOMRectReadOnly.fromRect(undefined);
		assert.deepEqual(
			[empty.x, empty.y, empty.width, empty.height],
			[0, 0, 0, 0],
		);
	});

	test('VirtualAbortController and AbortSignal.any fire abort once and throwIfAborted', () => {
		const c1 = new VirtualAbortController();
		const c2 = new VirtualAbortController();
		const combined = VirtualAbortSignal.any([c1.signal, c2.signal]);

		let calls = 0;
		combined.addEventListener('abort', () => {
			calls++;
		});
		combined.throwIfAborted();

		const reason = new Error('stop');
		c1.abort(reason);
		c2.abort(new Error('second'));

		assert.equal(calls, 1);
		assert.equal(combined.aborted, true);
		assert.equal(combined.reason, reason);
		assert.throws(
			() => combined.throwIfAborted(),
			(err) => err === reason,
		);
	});
});
