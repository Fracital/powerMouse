import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDOMParser, VirtualXMLSerializer } from './src/vdom/mdnDomCore.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDOMParser, VirtualXMLSerializer } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualDOMParser XML mode preserves CDATASection nodes and XMLSerializer round-trips them', () => {
	const parser = new VirtualDOMParser();
	const serializer = new VirtualXMLSerializer();
	const doc = parser.parseFromString(
		'<r><![CDATA[a < b & c > d]]></r>',
		'application/xml',
	);
	const root = doc.documentElement;
	assert.ok(root);
	assert.equal(root.childNodes.length, 1);
	const cdata = root.childNodes[0];
	assert.equal(cdata.nodeType, 4);
	assert.equal(cdata.nodeName, '#cdata-section');
	assert.equal(root.textContent, 'a < b & c > d');
	assert.equal(
		serializer.serializeToString(root),
		'<r><![CDATA[a < b & c > d]]></r>',
	);
});
