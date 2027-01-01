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

test('VirtualNode.normalize removes sole empty text node and merges adjacent text nodes safely', () => {
	const doc = new VirtualDocument();
	const d1 = doc.createElement('div');
	d1.appendChild(doc.createTextNode(''));
	d1.normalize();
	assert.equal(d1.childNodes.length, 0);

	const d2 = doc.createElement('div');
	d2.appendChild(doc.createTextNode(''));
	d2.appendChild(doc.createTextNode('hello'));
	d2.appendChild(doc.createTextNode(''));
	d2.appendChild(doc.createTextNode(' world'));
	d2.normalize();
	assert.equal(d2.childNodes.length, 1);
	assert.equal(d2.textContent, 'hello world');

	const d3 = doc.createElement('div');
	d3.appendChild(doc.createTextNode('a'));
	d3.appendChild(doc.createTextNode('b'));
	d3.normalize();
	assert.equal(d3.childNodes.length, 1);
	assert.equal(d3.textContent, 'ab');
});
