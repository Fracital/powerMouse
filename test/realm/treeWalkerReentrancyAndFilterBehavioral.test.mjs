import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDOMParser } from './src/vdom/mdnDomCore.ts';
			export { VirtualTreeWalker } from './src/vdom/mdnDomCore.ts';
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

const { VirtualDOMParser, VirtualTreeWalker } = mod;

describe('src/vdom/mdnDomCore.ts VirtualTreeWalker behavioral', () => {
	test('supports object filter acceptNode, SKIP vs REJECT, and parentNode/firstChild/lastChild', () => {
		const parser = new VirtualDOMParser();
		const doc = parser.parseFromString(
			'<root><skip><keep id="k1"/></skip><reject><keep id="k2"/></reject><keep id="k3"/></root>',
			'text/xml',
		);

		const walker = new VirtualTreeWalker(doc.documentElement, 1, {
			acceptNode(node) {
				if (node.localName === 'skip') return 3; // FILTER_SKIP
				if (node.localName === 'reject') return 2; // FILTER_REJECT
				return 1; // FILTER_ACCEPT
			},
		});

		const first = walker.firstChild();
		assert.equal(first.getAttribute('id'), 'k1');
		assert.equal(walker.parentNode(), null);

		const next = walker.nextNode();
		assert.equal(next.getAttribute('id'), 'k3');
		assert.equal(walker.nextNode(), null);

		walker.currentNode = doc.documentElement;
		const last = walker.lastChild();
		assert.equal(last.getAttribute('id'), 'k3');
	});

	test('throws InvalidStateError on re-entrant filter invocation', () => {
		const parser = new VirtualDOMParser();
		const doc = parser.parseFromString('<root><child/></root>', 'text/xml');

		const walker = new VirtualTreeWalker(doc.documentElement, 1, () => {
			walker.nextNode();
			return 1;
		});

		assert.throws(
			() => walker.firstChild(),
			(err) => err.name === 'InvalidStateError',
		);
	});
});
