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

describe('src/vdom/VirtualDOM.ts VirtualNode removeChild and replaceChild behavioral', () => {
	test('removeChild throws NotFoundError for non-children, relinks siblings, and clears _removeAllChildren', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const a = doc.createElement('span');
		const b = doc.createElement('em');
		const c = doc.createElement('b');
		const outsider = doc.createElement('i');

		assert.throws(
			() => parent.removeChild(outsider),
			(err) => err?.name === 'NotFoundError',
		);

		parent.append(a, b, c);
		assert.equal(parent.removeChild(b), b);
		assert.equal(b.parentNode, null);
		assert.equal(b.previousSibling, null);
		assert.equal(b.nextSibling, null);
		assert.equal(a.nextSibling, c);
		assert.equal(c.previousSibling, a);
		assert.deepEqual(parent.childNodes, [a, c]);

		parent._removeAllChildren();
		assert.equal(parent.childNodes.length, 0);
		assert.equal(parent.firstChild, null);
		assert.equal(parent.lastChild, null);
	});

	test('replaceChild handles same-node no-op, moving an existing sibling, and returning oldChild', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const a = doc.createElement('span');
		const b = doc.createElement('em');
		const c = doc.createElement('b');
		parent.append(a, b, c);

		assert.equal(parent.replaceChild(b, b), b);
		assert.deepEqual(parent.childNodes, [a, b, c]);

		assert.equal(parent.replaceChild(c, a), a);
		assert.equal(a.parentNode, null);
		assert.deepEqual(parent.childNodes, [c, b]);
		assert.equal(c.nextSibling, b);
		assert.equal(b.previousSibling, c);

		const d = doc.createElement('u');
		assert.equal(parent.replaceChild(d, b), b);
		assert.deepEqual(parent.childNodes, [c, d]);
	});
});
