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

test('getElementsByClassName splits only on WHATWG ASCII whitespace', () => {
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const e1 = doc.createElement('span');
	e1.setAttribute('class', 'a\u00a0b');
	const e2 = doc.createElement('span');
	e2.setAttribute('class', 'c\x0bd');
	root.appendChild(e1);
	root.appendChild(e2);
	doc.appendChild(root);

	assert.equal(root.getElementsByClassName('a\u00a0b').length, 1);
	assert.equal(root.getElementsByClassName('a\u00a0b')[0], e1);
	assert.equal(root.getElementsByClassName('c\x0bd').length, 1);
	assert.equal(root.getElementsByClassName('c\x0bd')[0], e2);
	assert.equal(doc.getElementsByClassName('a\u00a0b').length, 1);
	assert.equal(doc.getElementsByClassName('c\x0bd').length, 1);
});
