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

test('Attr identity is stable across getAttributeNode/setAttributeNode and attributes supports indexing and iteration', () => {
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const a = doc.createAttribute('data-foo');
	a.value = 'one';
	el.setAttributeNode(a);

	assert.equal(el.getAttributeNode('data-foo'), a);
	assert.equal(
		el.getAttributeNode('data-foo'),
		el.getAttributeNode('data-foo'),
	);

	el.setAttribute('b', '2');
	assert.equal(el.attributes.length, 2);
	assert.equal(el.attributes[0], a);
	assert.equal(el.attributes[1].name, 'b');
	assert.equal(el.attributes[1].value, '2');
	assert.equal(el.attributes[2], undefined);

	assert.deepEqual(
		[...el.attributes].map((x) => [x.name, x.value]),
		[
			['data-foo', 'one'],
			['b', '2'],
		],
	);

	el.removeAttributeNode(a);
	assert.equal(a.ownerElement, null);
	assert.equal(el.getAttributeNode('data-foo'), null);
	assert.equal(el.attributes.length, 1);
	assert.equal(el.attributes[0].name, 'b');
});
