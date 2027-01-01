import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('VirtualDOMParser XML resolves xmlns default/prefixed scopes and rejects unbound prefixes', async () => {
	const { VirtualDOMParser } = await loadDomCore();
	const parser = new VirtualDOMParser();

	const doc = parser.parseFromString(
		'<root xmlns="urn:a" xmlns:x="urn:x"><child/><x:item x:k="v" xml:lang="en"/><plain xmlns=""/></root>',
		'application/xml',
	);
	assert.equal(doc.querySelector('parsererror'), null);
	const root = doc.documentElement;
	assert.equal(root.namespaceURI, 'urn:a');
	assert.equal(root.children[0].namespaceURI, 'urn:a');
	assert.equal(root.children[1].namespaceURI, 'urn:x');
	assert.equal(root.children[1].prefix, 'x');
	assert.equal(root.children[1].localName, 'item');
	assert.equal(root.children[1].getAttributeNS('urn:x', 'k'), 'v');
	assert.equal(
		root.children[1].getAttributeNS(
			'http://www.w3.org/XML/1998/namespace',
			'lang',
		),
		'en',
	);
	assert.equal(root.children[2].namespaceURI, null);

	// Unbound prefix yields parsererror.
	const badEl = parser.parseFromString(
		'<root><missing:item/></root>',
		'application/xml',
	);
	assert.ok(badEl.querySelector('parsererror') !== null);

	const badAttr = parser.parseFromString(
		'<root missing:a="1"/>',
		'application/xml',
	);
	assert.ok(badAttr.querySelector('parsererror') !== null);
});
