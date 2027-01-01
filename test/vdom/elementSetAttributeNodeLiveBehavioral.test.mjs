import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('setAttributeNode attaches live Attr synced with element', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const attr = doc.createAttribute('data-x');
	attr.value = '10';

	assert.equal(el.setAttributeNode(attr), null);
	assert.equal(attr.ownerElement, el);
	assert.equal(el.getAttribute('data-x'), '10');

	attr.value = '99';
	assert.equal(el.getAttribute('data-x'), '99');
	assert.equal(attr.nodeValue, '99');
	assert.equal(attr.textContent, '99');

	el.setAttribute('data-x', '123');
	assert.equal(attr.value, '123');

	el.removeAttributeNode(attr);
	assert.equal(attr.ownerElement, null);
	assert.equal(attr.value, '123');
	attr.value = 'detached';
	assert.equal(el.getAttribute('data-x'), null);
	assert.equal(attr.value, 'detached');
});
