import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDOMParser,
				VirtualXMLSerializer,
			} from './src/vdom/mdnDomCore.ts';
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

const { VirtualDOMParser, VirtualXMLSerializer } = mod;

describe('src/vdom/mdnDomCore.ts VirtualDOMParser and VirtualXMLSerializer behavioral', () => {
	test('VirtualDOMParser parses HTML, XML, SVG and rejects unsupported MIME types', () => {
		const parser = new VirtualDOMParser();
		const htmlDoc = parser.parseFromString(
			'<html><body><p id="p1">hi</p></body></html>',
			'text/html',
		);
		assert.ok(htmlDoc.querySelector('#p1'));
		assert.equal(htmlDoc.querySelector('#p1').textContent, 'hi');

		const xmlDoc = parser.parseFromString(
			'<root><item k="v">text</item></root>',
			'application/xml',
		);
		assert.equal(xmlDoc.documentElement.localName, 'root');
		assert.equal(xmlDoc.querySelector('item').getAttribute('k'), 'v');

		const svgDoc = parser.parseFromString(
			'<svg><rect width="10"/></svg>',
			'image/svg+xml',
		);
		assert.equal(svgDoc.documentElement.localName, 'svg');

		assert.throws(
			() => parser.parseFromString('<a/>', 'application/json'),
			TypeError,
		);
	});

	test('VirtualXMLSerializer round-trips elements, escaping, empty tags, and comments', () => {
		const parser = new VirtualDOMParser();
		const serializer = new VirtualXMLSerializer();

		const doc = parser.parseFromString(
			'<root attr="a&amp;&quot;b"><!--note--><empty/><span>1 &lt; 2 &amp; 3</span></root>',
			'text/xml',
		);
		const out = serializer.serializeToString(doc.documentElement);
		assert.equal(
			out,
			'<root attr="a&amp;&quot;b"><!--note--><empty/><span>1 &lt; 2 &amp; 3</span></root>',
		);
	});
});
