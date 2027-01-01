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

test('VirtualElement.attributes exposes NamedNodeMap length/item/getNamedItem while staying a Map', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	assert.equal(el.attributes.length, 0);
	assert.equal(el.attributes.size, 0);
	assert.equal(el.attributes.item(0), null);
	assert.equal(el.attributes.getNamedItem('id'), null);

	el.setAttribute('id', 'main');
	el.setAttribute('data-k', 'v');
	assert.equal(el._attrMap instanceof Map, true);
	assert.equal(el.attributes.length, 2);
	assert.equal(el.attributes.size, 2);
	assert.equal(el.attributes.get('id'), 'main');
	assert.equal(el.attributes.item(0)?.name, 'id');
	assert.equal(el.attributes.item(0)?.value, 'main');
	assert.equal(el.attributes.item(1)?.name, 'data-k');
	assert.equal(el.attributes.item(1)?.value, 'v');
	assert.equal(el.attributes.item(2), null);
	assert.equal(el.attributes.getNamedItem('data-k')?.name, 'data-k');
	assert.equal(el.attributes.getNamedItem('data-k')?.value, 'v');

	el.removeAttribute('id');
	assert.equal(el.attributes.length, 1);
});
