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

test('removeChild pops last, splices middle, empties single, and bumps layoutMutationVersion without mutationSink', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	doc.mutationSink = null;
	const root = doc.createElement('div');
	doc.appendChild(root);

	const a = doc.createElement('span');
	const b = doc.createElement('span');
	const c = doc.createElement('span');
	root.appendChild(a);
	root.appendChild(b);
	root.appendChild(c);

	// Pop last child (c).
	const v0 = doc._layoutMutationVersion;
	assert.equal(root.removeChild(c), c);
	assert.equal(doc._layoutMutationVersion, v0 + 1);
	assert.equal(c.parentNode, null);
	assert.equal(c._childIndex, -1);
	assert.equal(b.nextSibling, null);
	assert.equal(a._childIndex, 0);
	assert.equal(b._childIndex, 1);

	// Remove first child (a) leaving b reindexed at 0.
	const v1 = doc._layoutMutationVersion;
	assert.equal(root.removeChild(a), a);
	assert.equal(doc._layoutMutationVersion, v1 + 1);
	assert.equal(b._childIndex, 0);
	assert.equal(b.previousSibling, null);
	assert.equal(b.nextSibling, null);

	// Remove sole remaining child (b).
	const v2 = doc._layoutMutationVersion;
	assert.equal(root.removeChild(b), b);
	assert.equal(doc._layoutMutationVersion, v2 + 1);
	assert.equal(root.childNodes.length, 0);
	assert.equal(b.parentNode, null);
});

test('removeChild emits remove mutation event when mutationSink is attached', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const events = [];
	doc.mutationSink = (ev) => {
		events.push(ev);
	};

	const a = doc.createElement('span');
	const b = doc.createElement('span');
	root.appendChild(a);
	root.appendChild(b);

	const v0 = doc._layoutMutationVersion;
	root.removeChild(b);
	root.removeChild(a);

	assert.equal(doc._layoutMutationVersion, v0 + 2);
	const removes = events.filter((ev) => ev.kind === 'remove');
	assert.deepEqual(removes, [
		{ kind: 'remove', parentId: root.nodeId, childId: b.nodeId },
		{ kind: 'remove', parentId: root.nodeId, childId: a.nodeId },
	]);
});
