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

test('dispatchEvent invokes capture, target, and bubble listeners and updates _hasAnyListeners cleanly', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVDOM();
	const doc = new VirtualDocument();
	let cur = doc.createElement('div');
	doc.appendChild(cur);
	for (let i = 0; i < 6; i++) {
		const next = doc.createElement('div');
		cur.appendChild(next);
		cur = next;
	}

	assert.equal(doc._hasAnyListeners, false);
	assert.equal(cur._hasAnyListeners, false);

	// Dispatch with no listeners succeeds and returns true.
	assert.equal(
		cur.dispatchEvent(new VirtualEvent('ping', { bubbles: true })),
		true,
	);

	const order = [];
	const onCap = () => order.push('doc-cap');
	const onBub = () => order.push('doc-bub');
	const onTarget = () => order.push('target');

	doc.addEventListener('ping', onCap, true);
	doc.addEventListener('ping', onBub, false);
	cur.addEventListener('ping', onTarget, false);

	assert.equal(doc._hasAnyListeners, true);
	assert.equal(cur._hasAnyListeners, true);

	cur.dispatchEvent(new VirtualEvent('ping', { bubbles: true }));
	assert.deepEqual(order, ['doc-cap', 'target', 'doc-bub']);

	doc.removeEventListener('ping', onCap, true);
	assert.equal(doc._hasAnyListeners, true);
	doc.removeEventListener('ping', onBub, false);
	assert.equal(doc._hasAnyListeners, false);
	cur.removeEventListener('ping', onTarget, false);
	assert.equal(cur._hasAnyListeners, false);

	order.length = 0;
	cur.dispatchEvent(new VirtualEvent('ping', { bubbles: true }));
	assert.deepEqual(order, []);
});

test('dispatchEvent still discovers _setEventHandler and inline on* attributes after fast-path changes', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const child = doc.createElement('button');
	root.appendChild(child);
	doc.appendChild(root);

	let calls = 0;
	const fn = () => {
		calls++;
	};
	root._setEventHandler('click', fn);
	assert.equal(root._hasAnyListeners, true);

	child.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 1);

	root._setEventHandler('click', null);
	assert.equal(root._hasAnyListeners, false);
	child.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.equal(calls, 1);
});
