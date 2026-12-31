import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualNode invariants for parentElement, parentNode, ownerDocument, isConnected, and getRootNode', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	assert.equal(doc.ownerDocument, null);
	assert.equal(html.ownerDocument, doc);
	assert.equal(html.parentNode, doc);
	assert.equal(html.parentElement, null);
	assert.equal(body.parentNode, html);
	assert.equal(body.parentElement, html);

	// Detached element invariants.
	const detached = doc.createElement('div');
	assert.equal(detached.isConnected, false);
	assert.equal(detached.parentNode, null);
	assert.equal(detached.parentElement, null);
	assert.equal(detached.getRootNode(), detached);
	assert.equal(detached.getRootNode({ composed: true }), detached);

	// Light DOM connected invariants.
	const host = doc.createElement('div');
	const lightChild = doc.createElement('span');
	host.appendChild(lightChild);
	assert.equal(host.isConnected, false);
	assert.equal(lightChild.isConnected, false);
	body.appendChild(host);
	assert.equal(host.isConnected, true);
	assert.equal(lightChild.isConnected, true);
	assert.equal(lightChild.getRootNode(), doc);
	assert.equal(lightChild.getRootNode({ composed: false }), doc);
	assert.equal(lightChild.getRootNode({ composed: true }), doc);

	// Shadow DOM connected invariants.
	const sr = host.attachShadow({ mode: 'open' });
	const shadowChild = doc.createElement('p');
	sr.appendChild(shadowChild);
	assert.equal(sr.isConnected, true);
	assert.equal(shadowChild.isConnected, true);
	assert.equal(shadowChild.getRootNode(), sr);
	assert.equal(shadowChild.getRootNode({ composed: false }), sr);
	assert.equal(shadowChild.getRootNode({ composed: true }), doc);

	// Detached host with shadow root is not connected.
	const detachedHost = doc.createElement('div');
	const detachedSr = detachedHost.attachShadow({ mode: 'closed' });
	const detachedShadowChild = doc.createElement('em');
	detachedSr.appendChild(detachedShadowChild);
	assert.equal(detachedShadowChild.isConnected, false);
	assert.equal(detachedShadowChild.getRootNode(), detachedSr);
	assert.equal(
		detachedShadowChild.getRootNode({ composed: true }),
		detachedHost,
	);
});
