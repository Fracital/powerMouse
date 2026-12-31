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

describe('src/vdom/VirtualDOM.ts VirtualDocument importNode, deferred upgrades, and createElementNS behavioral', () => {
	test('importNode validates input, clones fragments shallow/deep, and defers upgrades until batch ends', () => {
		const srcDoc = new VirtualDocument({ url: 'https://src.test/' });
		const dstDoc = new VirtualDocument({ url: 'https://dst.test/' });
		const host = srcDoc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });

		assert.throws(
			() => dstDoc.importNode(null),
			(err) => err?.name === 'TypeError',
		);
		assert.throws(
			() => dstDoc.importNode(srcDoc),
			(err) => err?.name === 'NotSupportedError',
		);
		assert.throws(
			() => dstDoc.importNode(sr),
			(err) => err?.name === 'NotSupportedError',
		);

		const frag = srcDoc.createDocumentFragment();
		const el = srcDoc.createElement('span');
		el.setAttribute('data-x', '1');
		el.appendChild(srcDoc.createTextNode('hi'));
		frag.appendChild(el);

		const shallow = dstDoc.importNode(frag, false);
		assert.equal(shallow.ownerDocument, dstDoc);
		assert.equal(shallow.childNodes.length, 0);

		const batches = [];
		dstDoc._onParsedElementsReady = (items) => {
			batches.push(items.map((n) => n.localName));
		};
		const deep = dstDoc.importNode(frag, true);
		assert.equal(deep.ownerDocument, dstDoc);
		assert.equal(deep.childNodes.length, 1);
		assert.equal(deep.firstChild.getAttribute('data-x'), '1');
		assert.equal(deep.firstChild.textContent, 'hi');
		assert.deepEqual(batches, [['span']]);
	});

	test('createElementNS normalizes empty namespace to null and rejects invalid names', () => {
		const doc = new VirtualDocument();
		const a = doc.createElementNS('', 'div');
		const b = doc.createElementNS(null, 'span');
		const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'path');

		assert.equal(a.namespaceURI, null);
		assert.equal(b.namespaceURI, null);
		assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');

		assert.throws(
			() => doc.createElementNS(null, ''),
			(err) => err?.name === 'InvalidCharacterError',
		);
		assert.throws(
			() => doc.createElementNS(null, 'bad tag'),
			(err) => err?.name === 'InvalidCharacterError',
		);
	});
});
