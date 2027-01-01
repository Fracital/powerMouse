import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument, parseHTMLDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('VirtualNode O(1) _connected flag matches DOM connectivity across tree, shadow, fragment, and clone operations', () => {
	const doc = new VirtualDocument();
	assert.equal(doc.isConnected, true);
	assert.equal(doc._isInLightDocument(), true);

	const html = doc.createElement('html');
	const body = doc.createElement('body');
	assert.equal(html.isConnected, false);
	assert.equal(body.isConnected, false);
	html.appendChild(body);
	assert.equal(body.isConnected, false);

	doc.appendChild(html);
	assert.equal(html.isConnected, true);
	assert.equal(body.isConnected, true);
	assert.equal(body._isInLightDocument(), true);

	// DocumentFragment connect
	const frag = doc.createDocumentFragment();
	assert.equal(frag.isConnected, false);
	const fParent = doc.createElement('div');
	const fChild = doc.createElement('span');
	fParent.appendChild(fChild);
	frag.appendChild(fParent);
	assert.equal(fParent.isConnected, false);
	assert.equal(fChild.isConnected, false);
	body.appendChild(frag);
	assert.equal(frag.isConnected, false);
	assert.equal(fParent.isConnected, true);
	assert.equal(fChild.isConnected, true);

	// ShadowRoot connectivity (connected iff host is connected)
	const host = doc.createElement('x-host');
	const srDetached = host.attachShadow({ mode: 'open' });
	const srChild = doc.createElement('p');
	srDetached.appendChild(srChild);
	assert.equal(srDetached.isConnected, false);
	assert.equal(srChild.isConnected, false);
	assert.equal(srChild._isInLightDocument(), false);

	body.appendChild(host);
	assert.equal(host.isConnected, true);
	assert.equal(srDetached.isConnected, true);
	assert.equal(srChild.isConnected, true);
	assert.equal(srChild._isInLightDocument(), false);
	assert.equal(fChild._isInLightDocument(), true);

	// Shadow attached directly to an already-connected host
	const host2 = doc.createElement('x-host2');
	body.appendChild(host2);
	const srConnected = host2.attachShadow({ mode: 'open' });
	assert.equal(srConnected.isConnected, true);
	const sr2Child = doc.createElement('em');
	srConnected.appendChild(sr2Child);
	assert.equal(sr2Child.isConnected, true);
	assert.equal(sr2Child._isInLightDocument(), false);

	// textContent fast paths on connected vs detached
	sr2Child.textContent = 'hello';
	assert.equal(sr2Child.firstChild.isConnected, true);
	sr2Child.textContent = 'world';
	assert.equal(sr2Child.firstChild.isConnected, true);
	const detachedEl = doc.createElement('div');
	detachedEl.textContent = 'off';
	assert.equal(detachedEl.firstChild.isConnected, false);

	// Reparent from connected to detached
	detachedEl.appendChild(fParent);
	assert.equal(fParent.isConnected, false);
	assert.equal(fChild.isConnected, false);

	// Disconnect host disconnects shadow root and shadow descendants
	host.remove();
	assert.equal(host.isConnected, false);
	assert.equal(srDetached.isConnected, false);
	assert.equal(srChild.isConnected, false);

	// Reconnect host restores shadow connectivity
	body.appendChild(host);
	assert.equal(host.isConnected, true);
	assert.equal(srDetached.isConnected, true);
	assert.equal(srChild.isConnected, true);

	// Deep cloneNode(true) is disconnected (and shadowRoot cloned only when clonable)
	const cloned = host.cloneNode(true);
	assert.equal(cloned.isConnected, false);
	if (cloned.shadowRoot) {
		assert.equal(cloned.shadowRoot.isConnected, false);
		assert.equal(cloned.shadowRoot.firstChild.isConnected, false);
	}

	// replaceChildren() disconnects removed nodes
	body.replaceChildren();
	assert.equal(host.isConnected, false);
	assert.equal(srDetached.isConnected, false);
	assert.equal(srChild.isConnected, false);
	assert.equal(host2.isConnected, false);
	assert.equal(srConnected.isConnected, false);

	// parseHTMLDocument initializes connected tree
	const parsed = parseHTMLDocument(
		'<!doctype html><html><body><div><span>ok</span></div></body></html>',
		'https://example.com/',
	);
	assert.equal(parsed.isConnected, true);
	assert.equal(parsed.querySelector('span').isConnected, true);

	// dispose clears top-level child connectivity
	doc.dispose();
	assert.equal(html.isConnected, false);
});
