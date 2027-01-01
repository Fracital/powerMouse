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

test('contains handles self, deep depth-12 hits, misses, null, and shadow boundaries', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	// Build depth-12 chain.
	const top = doc.createElement('div');
	body.appendChild(top);
	let cur = top;
	for (let i = 0; i < 12; i++) {
		const next = doc.createElement('div');
		cur.appendChild(next);
		cur = next;
	}
	const sibling = doc.createElement('span');
	body.appendChild(sibling);
	const detached = doc.createElement('p');

	assert.equal(top.contains(top), true);
	assert.equal(top.contains(cur), true);
	assert.equal(doc.contains(cur), true);
	assert.equal(cur.contains(top), false);
	assert.equal(top.contains(sibling), false);
	assert.equal(top.contains(detached), false);
	assert.equal(top.contains(null), false);

	// Shadow boundary: host does not contain shadow child, shadowRoot does.
	const host = doc.createElement('div');
	const sr = host.attachShadow({ mode: 'open' });
	const inner = doc.createElement('span');
	sr.appendChild(inner);
	body.appendChild(host);

	assert.equal(host.contains(inner), false);
	assert.equal(doc.contains(inner), false);
	assert.equal(sr.contains(inner), true);
});

test('isConnected and getRootNode update across detach, reattach, and nested shadow roots', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	const outerHost = doc.createElement('div');
	const outerSr = outerHost.attachShadow({ mode: 'open' });
	const innerHost = doc.createElement('section');
	const innerSr = innerHost.attachShadow({ mode: 'closed' });
	const leaf = doc.createElement('b');
	innerSr.appendChild(leaf);
	outerSr.appendChild(innerHost);

	assert.equal(leaf.isConnected, false);
	assert.equal(leaf.getRootNode(), innerSr);
	assert.equal(leaf.getRootNode({ composed: true }), outerHost);

	body.appendChild(outerHost);
	assert.equal(leaf.isConnected, true);
	assert.equal(leaf.getRootNode(), innerSr);
	assert.equal(leaf.getRootNode({ composed: true }), doc);

	body.removeChild(outerHost);
	assert.equal(leaf.isConnected, false);
	assert.equal(leaf.getRootNode({ composed: true }), outerHost);
});
