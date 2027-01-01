import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnDomCore.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualDOMParser assigns namespace by MIME type and VirtualXMLSerializer preserves non-HTML tag case', async () => {
	const { VirtualDOMParser, VirtualXMLSerializer } = await loadDomCore();
	const parser = new VirtualDOMParser();
	const serializer = new VirtualXMLSerializer();

	const svgDoc = parser.parseFromString(
		'<svg><defs><linearGradient id="g"><stop offset="0%"/></linearGradient></defs></svg>',
		'image/svg+xml',
	);
	const svgRoot = svgDoc.documentElement;
	assert.ok(svgRoot);
	assert.equal(svgRoot.namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(svgRoot.tagName, 'svg');
	const grad = svgRoot.childNodes[0].childNodes[0];
	assert.equal(grad.namespaceURI, 'http://www.w3.org/2000/svg');
	assert.equal(grad.tagName, 'linearGradient');
	assert.equal(
		serializer.serializeToString(svgRoot),
		'<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"><stop offset="0%"/></linearGradient></defs></svg>',
	);

	const xhtmlDoc = parser.parseFromString(
		'<html><body><div id="x">ok</div></body></html>',
		'application/xhtml+xml',
	);
	const xhtmlRoot = xhtmlDoc.documentElement;
	assert.ok(xhtmlRoot);
	assert.equal(xhtmlRoot.namespaceURI, 'http://www.w3.org/1999/xhtml');
	assert.equal(xhtmlRoot.tagName, 'HTML');
	assert.equal(
		serializer.serializeToString(xhtmlRoot),
		'<html><body><div id="x">ok</div></body></html>',
	);

	const xmlDoc = parser.parseFromString(
		'<RootNode><ChildItem k="1">v</ChildItem></RootNode>',
		'text/xml',
	);
	const xmlRoot = xmlDoc.documentElement;
	assert.ok(xmlRoot);
	assert.equal(xmlRoot.namespaceURI, null);
	assert.equal(xmlRoot.tagName, 'RootNode');
	assert.equal(xmlRoot.childNodes[0].namespaceURI, null);
	assert.equal(xmlRoot.childNodes[0].tagName, 'ChildItem');
	assert.equal(
		serializer.serializeToString(xmlRoot),
		'<RootNode><ChildItem k="1">v</ChildItem></RootNode>',
	);
});
