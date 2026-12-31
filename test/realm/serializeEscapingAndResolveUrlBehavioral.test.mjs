import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				serializeNode,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, serializeNode } = mod;

describe('src/vdom/VirtualDOM.ts serializeNode escaping and URL/origin resolution behavioral', () => {
	test('serializeNode escapes script/style close tags, comments, text, attrs, voids, and template content', () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		root.setAttribute('data-q', 'a&b"c<d>e');

		const script = doc.createElement('script');
		script.appendChild(doc.createTextNode('a < b && "</SCRIPT>"'));
		root.appendChild(script);

		const style = doc.createElement('style');
		style.appendChild(doc.createTextNode('.a>b{content:"</StYlE>"}'));
		root.appendChild(style);

		root.appendChild(doc.createTextNode('1 < 2 & 3 > 2'));
		root.appendChild(doc.createComment('x-->y--!>z'));
		root.appendChild(doc.createElement('br'));

		const tpl = doc.createElement('template');
		const tplSpan = doc.createElement('span');
		tplSpan.textContent = 'in-tpl';
		tpl.content.appendChild(tplSpan);
		root.appendChild(tpl);

		assert.equal(
			serializeNode(root),
			'<div data-q="a&amp;b&quot;c&lt;d&gt;e">' +
				'<script>a < b && "<\\/script>"</script>' +
				'<style>.a>b{content:"<\\/style>"}</style>' +
				'1 &lt; 2 &amp; 3 &gt; 2' +
				'<!--x--&gt;y--&gt;z-->' +
				'<br>' +
				'<template><span>in-tpl</span></template>' +
				'</div>',
		);
	});

	test('doc.origin and resolveElementUrl handle opaque, empty, absolute, and relative URLs', () => {
		const blankDoc = new VirtualDocument();
		assert.equal(blankDoc.origin, 'null');
		const blankAnchor = blankDoc.createElement('a');
		assert.equal(blankAnchor.href, '');
		blankAnchor.setAttribute('href', '   ');
		assert.equal(blankAnchor.href, '');
		blankAnchor.setAttribute('href', 'path/page.html');
		assert.equal(blankAnchor.href, 'path/page.html');

		const badUrlDoc = new VirtualDocument({ url: 'not a valid url' });
		assert.equal(badUrlDoc.origin, 'null');

		const httpDoc = new VirtualDocument({
			url: 'https://example.test/dir/index.html?x=1',
		});
		assert.equal(httpDoc.origin, 'https://example.test');
		const a = httpDoc.createElement('a');
		a.setAttribute('href', '   ');
		assert.equal(a.href, 'https://example.test/dir/index.html?x=1');
		a.setAttribute('href', '../next');
		assert.equal(a.href, 'https://example.test/next');
		a.setAttribute('href', 'https://other.test/abs');
		assert.equal(a.href, 'https://other.test/abs');
	});
});
