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

test('appendChild and insertBefore skip remove+reinsert when node is already in place with no observers', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const a = doc.createElement('span');
	const b = doc.createElement('span');
	const c = doc.createElement('span');
	parent.appendChild(a);
	parent.appendChild(b);
	parent.appendChild(c);
	doc.appendChild(parent);

	const verBefore = parent._childListVer;
	const mutations = [];
	const origEmit = doc._emitMutation;
	doc._emitMutation = (m) => mutations.push(m);
	try {
		// Re-appending the last child is a no-op.
		assert.equal(parent.appendChild(c), c);
		// Inserting b before c (its current nextSibling) is a no-op.
		assert.equal(parent.insertBefore(b, c), b);
		// Moving a before b (its current nextSibling) is a no-op.
		assert.equal(parent.insertBefore(a, b), a);
		// anchor.after(lastChild) where lastChild is already right after anchor is a no-op.
		b.after(c);
	} finally {
		doc._emitMutation = origEmit;
	}

	assert.equal(parent._childListVer, verBefore);
	assert.deepEqual(mutations, []);
	assert.deepEqual(Array.from(parent.childNodes), [a, b, c]);
	assert.equal(a.nextSibling, b);
	assert.equal(b.previousSibling, a);
	assert.equal(b.nextSibling, c);
	assert.equal(c.previousSibling, b);
	assert.equal(c.nextSibling, null);

	// Moving a non-adjacent child still reorders normally.
	assert.equal(parent.appendChild(a), a);
	assert.deepEqual(Array.from(parent.childNodes), [b, c, a]);
	assert.ok(parent._childListVer > verBefore);
});

test('appendChild and insertBefore still run remove+reinsert when a MutationObserver is active', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadVDOM();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const a = doc.createElement('span');
	const b = doc.createElement('span');
	parent.appendChild(a);
	parent.appendChild(b);

	const records = [];
	const observer = new VirtualMutationObserver((list) => {
		records.push(...list);
	});
	observer.observe(parent, { childList: true });

	const verBefore = parent._childListVer;
	assert.equal(parent.appendChild(b), b);
	assert.equal(parent.insertBefore(a, b), a);
	assert.ok(parent._childListVer > verBefore);
	assert.deepEqual(Array.from(parent.childNodes), [a, b]);
	observer.disconnect();
});
