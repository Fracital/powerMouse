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

test('Element.isEqualNode compares namespaceURI and prefix', () => {
	const doc = new VirtualDocument();
	const a1 = doc.createElementNS('urn:a', 'item');
	const a2 = doc.createElementNS('urn:a', 'item');
	const b = doc.createElementNS('urn:b', 'item');
	const p1 = doc.createElementNS('urn:a', 'x:item');
	const p2 = doc.createElementNS('urn:a', 'y:item');

	assert.equal(a1.isEqualNode(a2), true);
	assert.equal(a1.isEqualNode(b), false);
	assert.equal(p1.isEqualNode(p2), false);
	assert.equal(a1.isEqualNode(p1), false);
});
