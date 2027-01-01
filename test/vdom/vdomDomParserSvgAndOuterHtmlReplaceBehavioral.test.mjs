import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { VirtualDOMParser, VirtualXMLSerializer } from './src/vdom/mdnDomCore.ts';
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

const { VirtualDocument, VirtualDOMParser, VirtualXMLSerializer } = mod;

describe('src/vdom/mdnDomCore.ts DOMParser SVG/MathML and XMLSerializer edges', () => {
	test('parses SVG XML with self-closing elements, attributes, and serializes back cleanly', () => {
		const parser = new VirtualDOMParser();
		const serializer = new VirtualXMLSerializer();
		const xml =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><rect x="1" y="2" width="10" height="20"/></svg>';
		const doc = parser.parseFromString(xml, 'image/svg+xml');
		assert.ok(doc.documentElement);
		assert.equal(doc.documentElement.tagName.toLowerCase(), 'svg');
		const rect = doc.documentElement.firstElementChild;
		assert.ok(rect);
		assert.equal(rect.getAttribute('width'), '10');

		const out = serializer.serializeToString(doc.documentElement);
		assert.match(out, /<svg/);
		assert.match(out, /width="10"/);
		assert.match(out, /<rect[^>]*\/>/);
	});

	test('outerHTML setter replaces element inside parent and handles empty markup', () => {
		const doc = new VirtualDocument('https://example.com/');
		const html = doc.createElement('html');
		const body = doc.createElement('body');
		const target = doc.createElement('div');
		target.id = 'old';
		body.appendChild(target);
		html.appendChild(body);
		doc.appendChild(html);

		target.outerHTML = '<section id="new"><span>ok</span></section>';
		assert.equal(target.parentNode, null);
		assert.equal(body.childNodes.length, 1);
		const replaced = body.firstElementChild;
		assert.ok(replaced);
		assert.equal(replaced.id, 'new');
		assert.equal(replaced.textContent, 'ok');

		replaced.outerHTML = '';
		assert.equal(body.childNodes.length, 0);
	});
});
