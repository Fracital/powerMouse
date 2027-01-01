import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('VirtualDOM untracks detached children on append and skips descendant registration on subtree disconnect', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	// Detached parent + child: child is untracked when appended, still findable via getNodeById
	const detachedParent = doc.createElement('div');
	const detachedChild = doc.createElement('span');
	assert.equal(detachedParent._detachedTracked, true);
	assert.equal(detachedChild._detachedTracked, true);
	detachedParent.appendChild(detachedChild);
	assert.equal(detachedParent._detachedTracked, true);
	assert.equal(detachedChild._detachedTracked, false);
	assert.equal(doc.getNodeById(detachedChild.nodeId), detachedChild);

	// Removing child from detached parent re-tracks it as a detached root
	detachedParent.removeChild(detachedChild);
	assert.equal(detachedChild._detachedTracked, true);
	assert.equal(doc.getNodeById(detachedChild.nodeId), detachedChild);

	// Connected subtree disconnect tracks only the removed root, not descendants
	const root = doc.createElement('section');
	const inner = doc.createElement('p');
	const text = doc.createTextNode('hello');
	inner.appendChild(text);
	root.appendChild(inner);
	body.appendChild(root);
	assert.equal(root._detachedTracked, false);
	assert.equal(inner._detachedTracked, false);
	assert.equal(text._detachedTracked, false);

	body.removeChild(root);
	assert.equal(root.isConnected, false);
	assert.equal(inner.isConnected, false);
	assert.equal(root._detachedTracked, true);
	assert.equal(inner._detachedTracked, false);
	assert.equal(text._detachedTracked, false);
	assert.equal(doc.getNodeById(root.nodeId), root);
	assert.equal(doc.getNodeById(inner.nodeId), inner);
	assert.equal(doc.getNodeById(text.nodeId), text);
});
