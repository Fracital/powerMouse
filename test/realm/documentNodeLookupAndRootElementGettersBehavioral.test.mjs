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

describe('src/vdom/VirtualDOM.ts document getNodeById and root element getters behavioral', () => {
	test('getNodeById resolves connected, WeakRef detached, dead WeakRef cleanup, and strong fallback', () => {
		const doc = new VirtualDocument();
		assert.equal(doc.getNodeById(9999), null);

		const el = doc.createElement('div');
		assert.equal(doc.getNodeById(el.nodeId), el);

		// Simulate a cleared WeakRef entry; getNodeById removes it and falls back cleanly.
		doc.detachedNodesById.set(777, { deref: () => undefined });
		assert.equal(doc.getNodeById(777), null);
		assert.equal(doc.detachedNodesById.has(777), false);

		const strongEl = doc.createElement('span');
		doc.detachedNodesById.delete(strongEl.nodeId);
		doc.detachedStrongFallback.set(888, strongEl);
		assert.equal(doc.getNodeById(888), strongEl);
	});

	test('documentElement, head, body, children, and element count skip non-element nodes', () => {
		const doc = new VirtualDocument();
		assert.equal(doc.documentElement, null);
		assert.equal(doc.head, null);
		assert.equal(doc.body, null);
		assert.equal(doc.childElementCount, 0);
		assert.equal(doc.firstElementChild, null);
		assert.equal(doc.lastElementChild, null);

		const comment = doc.createComment('doctype-like');
		const html = doc.createElement('html');
		doc.append(comment, html);
		assert.equal(doc.documentElement, html);
		assert.equal(doc.childElementCount, 1);
		assert.equal(doc.firstElementChild, html);
		assert.equal(doc.lastElementChild, html);
		assert.deepEqual(doc.children, [html]);
		assert.equal(doc.head, null);
		assert.equal(doc.body, null);

		const head = doc.createElement('head');
		const body = doc.createElement('body');
		html.append(head, body);
		assert.equal(doc.head, head);
		assert.equal(doc.body, body);
	});
});
