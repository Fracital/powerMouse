import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('Node isSameNode and isEqualNode compare identity, attrs, text, and subtrees', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();

	const a = doc.createElement('div');
	a.setAttribute('id', 'x');
	a.appendChild(doc.createTextNode('hello'));

	const b = doc.createElement('div');
	b.setAttribute('id', 'x');
	b.appendChild(doc.createTextNode('hello'));

	assert.equal(a.isSameNode(a), true);
	assert.equal(a.isSameNode(b), false);
	assert.equal(a.isSameNode(null), false);

	assert.equal(a.isEqualNode(a), true);
	assert.equal(a.isEqualNode(b), true);
	assert.equal(a.isEqualNode(null), false);

	b.setAttribute('id', 'y');
	assert.equal(a.isEqualNode(b), false);
	b.setAttribute('id', 'x');
	b.firstChild.data = 'world';
	assert.equal(a.isEqualNode(b), false);
});

test('Node compareDocumentPosition reports same, ancestor/descendant, sibling order, and disconnected', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();

	const root = doc.createElement('div');
	const first = doc.createElement('span');
	const second = doc.createElement('em');
	const child = doc.createTextNode('hi');
	first.appendChild(child);
	root.appendChild(first);
	root.appendChild(second);

	const detached = doc.createElement('p');

	assert.equal(first.compareDocumentPosition(first), 0);
	assert.equal(root.compareDocumentPosition(child), 16 | 4);
	assert.equal(child.compareDocumentPosition(root), 8 | 2);
	assert.equal(first.compareDocumentPosition(second), 4);
	assert.equal(second.compareDocumentPosition(first), 2);
	assert.equal(child.compareDocumentPosition(second), 4);

	const disc = root.compareDocumentPosition(detached);
	assert.equal((disc & (1 | 32)) === (1 | 32), true);
});
