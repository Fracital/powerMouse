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

test('createElement and subtree connect bump layoutMutationVersion without mutationSink and update id/base/shadow indices', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	doc.mutationSink = null;

	const v0 = doc._layoutMutationVersion;
	const root = doc.createElement('div');
	assert.equal(doc._layoutMutationVersion, v0 + 1);
	doc.appendChild(root);

	const host = doc.createElement('section');
	host.setAttribute('id', 'h1');
	const child = doc.createElement('span');
	child.setAttribute('id', 'c1');
	const base = doc.createElement('base');
	base.setAttribute('href', 'https://example.com/');
	host.appendChild(child);
	host.appendChild(base);

	const sr = host.attachShadow({ mode: 'open' });
	const srChild = doc.createElement('em');
	sr.appendChild(srChild);

	doc._baseElementDirty = false;
	const vBefore = doc._layoutMutationVersion;
	root.appendChild(host);

	// 1 host append + 2 light child appends + 1 shadow child append = 4.
	assert.equal(doc._layoutMutationVersion, vBefore + 4);
	assert.equal(doc.getElementById('h1'), host);
	assert.equal(doc.getElementById('c1'), child);
	assert.equal(doc._baseElementDirty, true);
	assert.equal(doc._shadowRoots.has(sr), true);
	assert.equal(host._hostChildSynced, true);
	assert.equal(child._hostChildSynced, true);
	assert.equal(srChild._hostChildSynced, true);
});

test('createElement and subtree connect emit createElement and append events with mutationSink', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const events = [];
	doc.mutationSink = (ev) => {
		events.push(ev);
	};

	const parent = doc.createElement('div');
	const child = doc.createElement('p');
	parent.appendChild(child);

	const v0 = doc._layoutMutationVersion;
	root.appendChild(parent);
	assert.equal(doc._layoutMutationVersion, v0 + 2);

	const kinds = events.map((e) => e.kind);
	assert.deepEqual(kinds, [
		'createElement',
		'createElement',
		'append',
		'append',
	]);
	assert.equal(events[0].nodeId, parent.nodeId);
	assert.equal(events[1].nodeId, child.nodeId);
	assert.equal(events[2].parentId, parent.nodeId);
	assert.equal(events[2].childId, child.nodeId);
	assert.equal(events[3].parentId, root.nodeId);
	assert.equal(events[3].childId, parent.nodeId);
});
