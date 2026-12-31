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

describe('src/vdom/VirtualDOM.ts VirtualNode getRootNode, connectivity, and contains behavioral', () => {
	test('getRootNode respects composed flag across nested shadow roots and detached trees', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/app' });
		const docEl = doc.createElement('html');
		doc.appendChild(docEl);

		const detached = doc.createElement('section');
		assert.equal(detached.getRootNode(), detached);
		assert.equal(detached.isConnected, false);
		assert.equal(detached.baseURI, doc.baseURI);

		const host = doc.createElement('div');
		const outerShadow = host.attachShadow({ mode: 'open' });
		const innerHost = doc.createElement('span');
		outerShadow.appendChild(innerHost);
		const innerShadow = innerHost.attachShadow({ mode: 'open' });
		const leaf = doc.createElement('b');
		innerShadow.appendChild(leaf);

		// While host is detached, composed root stops at host and isConnected is false.
		assert.equal(leaf.getRootNode(), innerShadow);
		assert.equal(leaf.getRootNode({ composed: false }), innerShadow);
		assert.equal(leaf.getRootNode({ composed: true }), host);
		assert.equal(innerShadow.getRootNode({ composed: true }), host);
		assert.equal(leaf.isConnected, false);
		assert.equal(innerShadow.isConnected, false);

		// Connecting host makes shadow nodes connected, but not in the light document.
		docEl.appendChild(host);
		assert.equal(leaf.getRootNode(), innerShadow);
		assert.equal(leaf.getRootNode({ composed: true }), doc);
		assert.equal(leaf.isConnected, true);
		assert.equal(innerShadow.isConnected, true);
		assert.equal(host._isInLightDocument(), true);
		assert.equal(leaf._isInLightDocument(), false);
	});

	test('contains, hasChildNodes, parentElement, and sibling links stay consistent', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const first = doc.createTextNode('a');
		const mid = doc.createElement('span');
		const last = doc.createComment('c');

		assert.equal(parent.hasChildNodes(), false);
		assert.equal(parent.firstChild, null);
		assert.equal(parent.lastChild, null);
		assert.equal(parent.contains(null), false);
		assert.equal(parent.contains(parent), true);

		parent.appendChild(first);
		parent.appendChild(mid);
		parent.appendChild(last);

		assert.equal(parent.hasChildNodes(), true);
		assert.equal(parent.firstChild, first);
		assert.equal(parent.lastChild, last);
		assert.equal(first.previousSibling, null);
		assert.equal(first.nextSibling, mid);
		assert.equal(mid.previousSibling, first);
		assert.equal(mid.nextSibling, last);
		assert.equal(last.nextSibling, null);
		assert.equal(mid.parentElement, parent);
		assert.equal(doc.parentElement, null);
		assert.equal(parent.contains(mid), true);
		assert.equal(mid.contains(parent), false);
	});
});
