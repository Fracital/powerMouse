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

describe('src/vdom/VirtualDOM.ts VirtualDocument attr, PI, and NSResolver factories behavioral', () => {
	test('createAttribute and createAttributeNS populate metadata and mirror nodeValue/textContent', () => {
		const doc = new VirtualDocument();
		const attr = doc.createAttribute('Data-Foo');
		assert.equal(attr.nodeType, 2);
		assert.equal(attr.name, 'data-foo');
		assert.equal(attr.localName, 'data-foo');
		assert.equal(attr.nodeName, 'data-foo');
		assert.equal(attr.namespaceURI, null);
		assert.equal(attr.prefix, null);
		assert.equal(attr.specified, true);
		assert.equal(attr.ownerElement, null);
		assert.equal(attr.ownerDocument, doc);
		assert.equal(attr.value, '');

		attr.nodeValue = 'abc';
		assert.equal(attr.value, 'abc');
		assert.equal(attr.textContent, 'abc');
		attr.textContent = null;
		assert.equal(attr.value, '');

		const nsAttr = doc.createAttributeNS(
			'http://www.w3.org/1999/xlink',
			'xlink:Href',
		);
		assert.equal(nsAttr.nodeType, 2);
		assert.equal(nsAttr.name, 'xlink:Href');
		assert.equal(nsAttr.prefix, 'xlink');
		assert.equal(nsAttr.localName, 'Href');
		assert.equal(nsAttr.namespaceURI, 'http://www.w3.org/1999/xlink');
		assert.equal(nsAttr.ownerDocument, doc);
		nsAttr.nodeValue = '#top';
		assert.equal(nsAttr.value, '#top');
		nsAttr.textContent = undefined;
		assert.equal(nsAttr.value, '');

		const bareNsAttr = doc.createAttributeNS(null, 'Role');
		assert.equal(bareNsAttr.prefix, null);
		assert.equal(bareNsAttr.localName, 'Role');
		assert.equal(bareNsAttr.namespaceURI, null);
	});

	test('createProcessingInstruction and createNSResolver return expected nodes', () => {
		const doc = new VirtualDocument();
		const pi = doc.createProcessingInstruction(
			'xml-stylesheet',
			'type="text/xsl"',
		);
		assert.equal(pi.nodeType, 7);
		assert.equal(pi.target, 'xml-stylesheet');
		assert.equal(pi.nodeName, 'xml-stylesheet');
		assert.equal(pi.data, 'type="text/xsl"');
		assert.equal(pi.nodeValue, 'type="text/xsl"');
		assert.equal(pi.ownerDocument, doc);

		pi.nodeValue = 'href="a.xsl"';
		assert.equal(pi.data, 'href="a.xsl"');
		pi.nodeValue = null;
		assert.equal(pi.data, '');

		const el = doc.createElement('svg');
		assert.equal(doc.createNSResolver(el), el);
		assert.equal(doc.createNSResolver(null), null);
	});
});
