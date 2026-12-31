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

describe('src/vdom/VirtualDOM.ts _suppressTextMutations and nodeValue normalization behavioral', () => {
	test('_suppressTextMutations skips createText mutation while registering the node', () => {
		const doc = new VirtualDocument();
		const mutations = [];
		doc.mutationSink = (m) => mutations.push(m);

		doc._suppressTextMutations = true;
		const silent = doc.createTextNode('body');
		doc._suppressTextMutations = false;

		assert.equal(doc.getNodeById(silent.nodeId), silent);
		assert.equal(mutations.length, 0);

		const loud = doc.createTextNode('shown');
		assert.deepEqual(mutations, [
			{ kind: 'createText', nodeId: loud.nodeId, data: 'shown' },
		]);
	});

	test('VirtualText and VirtualComment nodeValue mirror data and normalize null/undefined', () => {
		const doc = new VirtualDocument();
		const t = doc.createTextNode('init');
		t.nodeValue = null;
		assert.equal(t.data, '');
		assert.equal(t.textContent, '');
		t.nodeValue = undefined;
		assert.equal(t.data, '');
		t.nodeValue = 42;
		assert.equal(t.data, '42');
		assert.equal(t.nodeValue, '42');

		const c = doc.createComment('c0');
		c.nodeValue = null;
		assert.equal(c.data, '');
		c.nodeValue = undefined;
		assert.equal(c.data, '');
		c.nodeValue = 'updated';
		assert.equal(c.data, 'updated');
		assert.equal(c.nodeValue, 'updated');

		// Element sibling getters on VirtualText skip text and comment nodes.
		const wrap = doc.createElement('div');
		const before = doc.createElement('a');
		const after = doc.createElement('b');
		wrap.append(
			before,
			doc.createComment('x'),
			t,
			doc.createTextNode('y'),
			after,
		);
		assert.equal(t.previousElementSibling, before);
		assert.equal(t.nextElementSibling, after);
	});
});
