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

test('NODE_TYPE constants and VirtualNode.contains match DOM node types and tree membership', async () => {
	const { NODE_TYPE, VirtualDocument } = await loadVdom();

	assert.deepEqual(NODE_TYPE, {
		ELEMENT_NODE: 1,
		TEXT_NODE: 3,
		COMMENT_NODE: 8,
		DOCUMENT_NODE: 9,
		DOCUMENT_FRAGMENT_NODE: 11,
	});

	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	const text = doc.createTextNode('hi');
	const comment = doc.createComment('note');
	const frag = doc.createDocumentFragment();
	const detached = doc.createElement('p');

	child.appendChild(text);
	parent.appendChild(child);
	parent.appendChild(comment);
	doc.appendChild(parent);

	assert.equal(doc.nodeType, NODE_TYPE.DOCUMENT_NODE);
	assert.equal(parent.nodeType, NODE_TYPE.ELEMENT_NODE);
	assert.equal(text.nodeType, NODE_TYPE.TEXT_NODE);
	assert.equal(comment.nodeType, NODE_TYPE.COMMENT_NODE);
	assert.equal(frag.nodeType, NODE_TYPE.DOCUMENT_FRAGMENT_NODE);

	assert.equal(doc.contains(parent), true);
	assert.equal(doc.contains(text), true);
	assert.equal(parent.contains(parent), true);
	assert.equal(parent.contains(child), true);
	assert.equal(parent.contains(text), true);
	assert.equal(parent.contains(comment), true);
	assert.equal(child.contains(parent), false);
	assert.equal(parent.contains(detached), false);
	assert.equal(parent.contains(null), false);
});
