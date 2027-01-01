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

test('disconnecting a subtree clears id index, base element, active/focus state, shadow root, and runs onDisconnected', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const disconnected = [];
	doc.customElementHooks = {
		onDisconnected(el) {
			disconnected.push(el.localName);
		},
	};
	const focusChanges = [];
	doc._onFocusChange = (id, focused) => {
		focusChanges.push([id, focused]);
	};

	const host = doc.createElement('section');
	host.setAttribute('id', 'host');
	const child = doc.createElement('span');
	child.setAttribute('id', 'child');
	const base = doc.createElement('base');
	base.setAttribute('href', 'https://example.com/');
	host.appendChild(child);
	host.appendChild(base);

	const sr = host.attachShadow({ mode: 'open' });
	const srChild = doc.createElement('em');
	srChild.setAttribute('id', 'sr-child');
	sr.appendChild(srChild);

	root.appendChild(host);
	assert.equal(doc.getElementById('host'), host);
	assert.equal(doc.getElementById('child'), child);
	assert.equal(doc._shadowRoots.has(sr), true);

	doc._setActiveElement(child);
	doc._pointerLockElement = host;
	doc._fullscreenElement = host;
	doc._baseElement = base;
	doc._baseElementDirty = false;

	root.removeChild(host);

	assert.equal(host.isConnected, false);
	assert.equal(child.isConnected, false);
	assert.equal(sr.isConnected, false);
	assert.equal(srChild.isConnected, false);
	assert.equal(doc.getElementById('host'), null);
	assert.equal(doc.getElementById('child'), null);
	assert.equal(doc._baseElement, null);
	assert.equal(doc._baseElementDirty, true);
	assert.equal(doc._vdomActiveElement, null);
	assert.equal(doc._pointerLockElement, null);
	assert.equal(doc._fullscreenElement, null);
	assert.equal(doc._shadowRoots.has(sr), false);
	assert.deepEqual(focusChanges, [[child.nodeId, false]]);
	assert.deepEqual(disconnected, ['section', 'span', 'base', 'em']);
});

test('disconnecting a base element without attrs still clears _baseElement', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	doc.appendChild(root);

	const base = doc.createElement('base');
	root.appendChild(base);
	doc._baseElement = base;
	doc._baseElementDirty = false;

	root.removeChild(base);
	assert.equal(doc._baseElement, null);
	assert.equal(doc._baseElementDirty, true);
});
