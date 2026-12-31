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

describe('src/vdom/VirtualDOM.ts setAttributeNode, toggleAttribute, and element traversal behavioral', () => {
	test('setAttributeNode and setAttributeNodeNS validate input and normalize null/undefined values', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		for (const bad of [null, undefined, 'x', 42, {}, { name: 123 }]) {
			assert.throws(() => el.setAttributeNode(bad), TypeError);
			assert.throws(() => el.setAttributeNodeNS(bad), TypeError);
		}

		assert.equal(el.setAttributeNode({ name: 'data-a', value: 'v1' }), null);
		assert.equal(el.getAttribute('data-a'), 'v1');
		assert.equal(el.setAttributeNode({ name: 'data-b', value: null }), null);
		assert.equal(el.getAttribute('data-b'), '');
		assert.equal(
			el.setAttributeNodeNS({ name: 'data-c', value: undefined }),
			null,
		);
		assert.equal(el.getAttribute('data-c'), '');
	});

	test('toggleAttribute honors force and element sibling/child getters skip non-element nodes', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');

		assert.equal(parent.toggleAttribute('hidden', false), false);
		assert.equal(parent.hasAttribute('hidden'), false);
		assert.equal(parent.toggleAttribute('hidden', true), true);
		assert.equal(parent.getAttribute('hidden'), '');
		assert.equal(parent.toggleAttribute('hidden', true), true);
		assert.equal(parent.toggleAttribute('hidden'), false);
		assert.equal(parent.hasAttribute('hidden'), false);
		assert.equal(parent.toggleAttribute('hidden'), true);
		assert.equal(parent.toggleAttribute('hidden', false), false);

		const t1 = doc.createTextNode('lead');
		const a = doc.createElement('a');
		const c1 = doc.createComment('mid');
		const b = doc.createElement('b');
		const t2 = doc.createTextNode('trail');
		parent.append(t1, a, c1, b, t2);

		assert.equal(parent.childElementCount, 2);
		assert.equal(parent.firstElementChild, a);
		assert.equal(parent.lastElementChild, b);
		assert.equal(a.previousElementSibling, null);
		assert.equal(a.nextElementSibling, b);
		assert.equal(b.previousElementSibling, a);
		assert.equal(b.nextElementSibling, null);
	});
});
