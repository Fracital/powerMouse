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

describe('src/vdom/VirtualDOM.ts ParentNode append/prepend and replaceChild self behavioral', () => {
	test('append/prepend handle empty, single string, and mixed args while replaceChild(x, x) is a no-op', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		parent.append();
		parent.prepend();
		assert.equal(parent.childNodes.length, 0);

		parent.append('mid');
		assert.equal(parent.childNodes.length, 1);
		assert.equal(parent.firstChild.textContent, 'mid');

		const a = doc.createElement('a');
		const b = doc.createElement('b');
		parent.prepend(a, 'p-');
		parent.append('-s', b);
		assert.deepEqual(
			parent.childNodes.map((n) => n.nodeName),
			['A', '#text', '#text', '#text', 'B'],
		);
		assert.equal(parent.textContent, 'p-mid-s');

		const mutations = [];
		doc.mutationSink = (m) => mutations.push(m);
		assert.equal(parent.replaceChild(a, a), a);
		assert.equal(mutations.length, 0);

		// When all preceding siblings are excluded, before() falls back to parent.firstChild.
		b.before(a, 'moved');
		assert.equal(parent.firstChild.nodeName, '#text');
		assert.equal(parent.childNodes[parent.childNodes.length - 3], a);
		assert.equal(
			parent.childNodes[parent.childNodes.length - 2].textContent,
			'moved',
		);
		assert.equal(parent.lastChild, b);
	});
});
