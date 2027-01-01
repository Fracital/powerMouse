import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualElement.getAttributeNode returns Attr-like object or null', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const div = doc.createElement('div');
	div.setAttribute('DATA-ID', 'abc');

	assert.equal(div.getAttributeNode('missing'), null);
	const attr = div.getAttributeNode('data-id');
	assert.ok(attr);
	assert.equal(attr.nodeType, 2);
	assert.equal(attr.name, 'data-id');
	assert.equal(attr.localName, 'data-id');
	assert.equal(attr.value, 'abc');
	assert.equal(attr.specified, true);
	assert.equal(attr.ownerElement, div);
	assert.equal(attr.ownerDocument, doc);

	assert.equal(div.getAttributeNode('DATA-ID').value, 'abc');

	attr.value = 'xyz';
	assert.equal(div.getAttribute('data-id'), 'xyz');
});
