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

test('promoteNodeToConnected skips FinalizationRegistry.unregister when node is not in detachedNodesById', async () => {
	const { VirtualDocument, parseHTMLDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	doc.appendChild(host);

	// Keep a detached node in detachedStrongFallback so the skip early-return does not trigger.
	const bystander = doc.createElement('span');
	assert.ok(bystander);

	// Track FinalizationRegistry.unregister calls.
	const unregistered = [];
	const origUnregister = doc.detachedRegistry.unregister.bind(
		doc.detachedRegistry,
	);
	doc.detachedRegistry.unregister = (token) => {
		unregistered.push(token);
		return origUnregister(token);
	};

	// Parsing HTML into a connected container creates nodes with _skipDetachedRegister = true.
	const cards = Array.from(
		{ length: 40 },
		(_, i) => `<article class="c"><h2>${i}</h2><p>text</p></article>`,
	).join('');
	host.innerHTML = cards;
	assert.equal(host.children.length, 40);
	assert.equal(unregistered.length, 0);

	// A node that WAS flushed into detachedNodesById still unregisters when connected.
	const flushed = doc.createElement('section');
	doc._flushPendingDetachedNodes();
	assert.equal(doc.detachedNodesById.has(flushed.nodeId), true);
	host.appendChild(flushed);
	assert.equal(doc.detachedNodesById.has(flushed.nodeId), false);
	assert.equal(unregistered.length, 1);
	assert.equal(unregistered[0], flushed);

	// parseHTMLDocument also produces valid connected tree with zero wasted unregister calls.
	const parsed = parseHTMLDocument('<html><body><div>ok</div></body></html>');
	assert.equal(parsed.body.textContent, 'ok');
});
