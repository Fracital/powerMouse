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

describe('src/vdom/VirtualDOM.ts VirtualNode insertBefore hierarchy and cross-document behavioral', () => {
	test('throws HierarchyRequestError and NotFoundError on invalid insertions', () => {
		const doc = new VirtualDocument({ url: 'https://a.test/' });
		const parent = doc.createElement('div');
		const child = doc.createElement('span');
		const outsider = doc.createElement('b');
		const text = doc.createTextNode('t');
		const comment = doc.createComment('c');
		const sr = outsider.attachShadow({ mode: 'open' });
		parent.appendChild(child);

		assert.throws(
			() => text.appendChild(outsider),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => comment.appendChild(outsider),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => parent.appendChild(doc),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => parent.appendChild(sr),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => parent.appendChild(parent),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => child.appendChild(parent),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => parent.insertBefore(child, outsider),
			(err) => err?.name === 'NotFoundError',
		);

		// Inserting a node before itself is a no-op.
		assert.equal(parent.insertBefore(child, child), child);
		assert.deepEqual(parent.childNodes, [child]);
	});

	test('adopts same-origin or about:blank nodes and rejects cross-document nodes', () => {
		const docA = new VirtualDocument({ url: 'https://a.test/1' });
		const blank = new VirtualDocument();
		const docB = new VirtualDocument({ url: 'https://b.test/2' });
		const host = docA.createElement('div');
		const blankEl = blank.createElement('em');
		const foreignEl = docB.createElement('p');

		host.appendChild(blankEl);
		assert.equal(blankEl.ownerDocument, docA);

		assert.throws(
			() => host.appendChild(foreignEl),
			/Cross-document node access denied/,
		);
	});
});
