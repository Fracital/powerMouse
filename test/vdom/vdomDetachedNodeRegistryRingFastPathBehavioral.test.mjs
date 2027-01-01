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

test('batch-flushing detached nodes past cache limit preserves nodeId lookups and promotion', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const created = [];
	for (let i = 0; i < 650; i++) {
		const el = doc.createElement('span');
		created.push(el);
	}

	// Early and late detached nodes remain resolvable by nodeId after batch flush.
	assert.equal(doc.getNodeById(created[0].nodeId), created[0]);
	assert.equal(doc.getNodeById(created[300].nodeId), created[300]);
	assert.equal(doc.getNodeById(created[649].nodeId), created[649]);

	// Promoting a flushed detached node keeps it resolvable by nodeId.
	root.appendChild(created[0]);
	assert.equal(created[0].isConnected, true);
	assert.equal(doc.getNodeById(created[0].nodeId), created[0]);

	// Detached subtree children are still discoverable when parent is flushed.
	const parent = doc.createElement('section');
	const child = doc.createElement('p');
	parent.appendChild(child);
	for (let i = 0; i < 200; i++) {
		doc.createTextNode('x');
	}
	assert.equal(doc.getNodeById(parent.nodeId), parent);
	assert.equal(doc.getNodeById(child.nodeId), child);
});
