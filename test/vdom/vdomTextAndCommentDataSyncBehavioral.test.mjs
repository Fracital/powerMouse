import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualText synchronizes data, nodeValue, textContent, cloneNode, and sibling pointers', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const p = doc.createElement('p');
	const before = doc.createElement('b');
	const t = doc.createTextNode('hello');
	const after = doc.createElement('i');

	p.appendChild(before);
	p.appendChild(t);
	p.appendChild(after);

	assert.equal(t.nodeType, 3);
	assert.equal(t.nodeName, '#text');
	assert.equal(t.data, 'hello');
	assert.equal(t.nodeValue, 'hello');
	assert.equal(t.textContent, 'hello');
	assert.equal(t.previousElementSibling, before);
	assert.equal(t.nextElementSibling, after);

	// Updating data syncs nodeValue and textContent.
	t.data = 'world';
	assert.equal(t.nodeValue, 'world');
	assert.equal(t.textContent, 'world');

	// Updating nodeValue syncs data and null/undefined coerce to ''.
	t.nodeValue = 'again';
	assert.equal(t.data, 'again');
	t.nodeValue = null;
	assert.equal(t.data, '');
	t.nodeValue = undefined;
	assert.equal(t.data, '');

	// Updating textContent syncs data.
	t.textContent = 'final';
	assert.equal(t.data, 'final');

	// cloneNode produces independent VirtualText copy.
	const clone = t.cloneNode();
	assert.notEqual(clone, t);
	assert.equal(clone.data, 'final');
	clone.data = 'copy';
	assert.equal(t.data, 'final');
});

test('VirtualComment synchronizes data, nodeValue, and textContent', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const c = doc.createComment('initial');

	assert.equal(c.nodeType, 8);
	assert.equal(c.nodeName, '#comment');
	assert.equal(c.data, 'initial');
	assert.equal(c.nodeValue, 'initial');
	assert.equal(c.textContent, 'initial');

	c.data = 'updated';
	assert.equal(c.nodeValue, 'updated');
	assert.equal(c.textContent, 'updated');

	c.nodeValue = null;
	assert.equal(c.data, '');

	c.textContent = 'done';
	assert.equal(c.data, 'done');
});
