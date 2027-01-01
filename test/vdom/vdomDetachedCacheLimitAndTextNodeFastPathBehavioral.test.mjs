import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('detached node cache raises buffer to 512 and uses WeakRef with lazy pruning while preserving nodeId lookup and promotion', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const nodes = [];
	for (let i = 0; i < 1400; i++) {
		nodes.push(doc.createTextNode('t' + i));
	}

	assert.equal(doc.getNodeById(nodes[0].nodeId), nodes[0]);
	assert.equal(doc.getNodeById(nodes[700].nodeId), nodes[700]);
	assert.equal(doc.getNodeById(nodes[1399].nodeId), nodes[1399]);

	root.appendChild(nodes[0]);
	assert.equal(nodes[0].isConnected, true);
	assert.equal(doc.getNodeById(nodes[0].nodeId), nodes[0]);

	// Detached subtree children stay discoverable after batch flush.
	const box = doc.createElement('div');
	const child = doc.createElement('span');
	box.appendChild(child);
	for (let i = 0; i < 600; i++) {
		doc.createTextNode('z');
	}
	assert.equal(doc.getNodeById(box.nodeId), box);
	assert.equal(doc.getNodeById(child.nodeId), child);
});
