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

describe('src/vdom/VirtualDOM.ts ChildNode viable sibling edges behavioral', () => {
	test('before and after skip excluded siblings when computing insertion point', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const a = doc.createElement('a');
		const b = doc.createElement('b');
		const c = doc.createElement('c');
		parent.append(a, b, c);

		b.before(a, 'x');
		assert.deepEqual(
			parent.childNodes.map((n) => n.nodeName),
			['A', '#text', 'B', 'C'],
		);
		assert.equal(parent.childNodes[1].textContent, 'x');

		b.after(c, 'y');
		assert.deepEqual(
			parent.childNodes.map((n) => n.nodeName),
			['A', '#text', 'B', 'C', '#text'],
		);
		assert.equal(parent.childNodes[4].textContent, 'y');
	});

	test('replaceWith handles self-inclusion, empty args, and detached no-ops', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const a = doc.createElement('a');
		const b = doc.createElement('b');
		const c = doc.createElement('c');
		parent.append(a, b, c);

		// Including self inside replaceWith re-inserts self before viableNext.
		b.replaceWith(b, doc.createTextNode('after-b'));
		assert.deepEqual(
			parent.childNodes.map((n) => n.nodeName),
			['A', 'B', '#text', 'C'],
		);

		// Empty replaceWith removes the node.
		b.replaceWith();
		assert.deepEqual(
			parent.childNodes.map((n) => n.nodeName),
			['A', '#text', 'C'],
		);

		// Detached operations are no-ops.
		const detached = doc.createElement('span');
		detached.before('x');
		detached.after('y');
		detached.replaceWith('z');
		detached.remove();
		assert.equal(detached.parentNode, null);
	});
});
