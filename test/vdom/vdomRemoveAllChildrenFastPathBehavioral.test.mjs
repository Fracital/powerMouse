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

test('_removeAllChildren clears connected and detached children, updates caches, and emits remove events', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const events = [];
	doc.mutationSink = (ev) => {
		events.push(ev);
	};

	const a = doc.createElement('span');
	a.setAttribute('id', 'a');
	const b = doc.createElement('span');
	b.setAttribute('id', 'b');
	const t = doc.createTextNode('txt');
	root.appendChild(a);
	root.appendChild(t);
	root.appendChild(b);

	const v0 = doc._layoutMutationVersion;
	const cv0 = doc._classCacheVersion;
	root._removeAllChildren();

	assert.equal(root.childNodes.length, 0);
	assert.equal(a.parentNode, null);
	assert.equal(a.isConnected, false);
	assert.equal(a._childIndex, -1);
	assert.equal(b.parentNode, null);
	assert.equal(b.isConnected, false);
	assert.equal(t.parentNode, null);
	assert.equal(doc.getElementById('a'), null);
	assert.equal(doc.getElementById('b'), null);
	assert.equal(doc._layoutMutationVersion, v0 + 3);
	assert.ok(doc._classCacheVersion > cv0);

	const removes = events.filter((ev) => ev.kind === 'remove');
	assert.deepEqual(removes, [
		{ kind: 'remove', parentId: root.nodeId, childId: b.nodeId },
		{ kind: 'remove', parentId: root.nodeId, childId: t.nodeId },
		{ kind: 'remove', parentId: root.nodeId, childId: a.nodeId },
	]);

	// Detached bulk clear bumps _detachedChildVersion and _fragmentIdCacheVer.
	const det = doc.createElement('section');
	const d1 = doc.createElement('p');
	const d2 = doc.createElement('p');
	det.appendChild(d1);
	det.appendChild(d2);
	const dv0 = doc._detachedChildVersion;
	const fv0 = doc._fragmentIdCacheVer;
	det._removeAllChildren();
	assert.equal(det.childNodes.length, 0);
	assert.equal(d1.parentNode, null);
	assert.equal(d2.parentNode, null);
	assert.equal(doc._detachedChildVersion, dv0 + 1);
	assert.equal(doc._fragmentIdCacheVer, fv0 + 1);
});
