import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('VirtualDOM innerHTML on connected parent skips detached tracking while preserving getNodeById across remove/reattach', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const host = doc.createElement('div');
	html.appendChild(body);
	body.appendChild(host);
	doc.appendChild(html);

	// Seed a detached node so detachedStrongFallback.size > 0
	const orphan = doc.createElement('span');
	orphan.id = 'orphan';
	assert.equal(doc.getNodeById(orphan.nodeId), orphan);
	assert.equal(orphan._detachedTracked, true);

	// Parse HTML into connected host while detached nodes already exist
	host.innerHTML =
		'<div class="row" id="r1"><span>one</span></div><div class="row" id="r2"><span>two</span></div>';
	const r1 = doc.getElementById('r1');
	const r2 = doc.getElementById('r2');
	assert.ok(r1 && r2);
	assert.equal(r1.isConnected, true);
	assert.equal(r1._detachedTracked, false);
	assert.equal(doc.getNodeById(r1.nodeId), r1);

	// Replace innerHTML: old r1 becomes detached and tracked, new r3 stays untracked
	host.innerHTML = '<div class="row" id="r3"><span>three</span></div>';
	assert.equal(r1.isConnected, false);
	assert.equal(r1._detachedTracked, true);
	assert.equal(doc.getNodeById(r1.nodeId), r1);
	const r3 = doc.getElementById('r3');
	assert.ok(r3);
	assert.equal(r3._detachedTracked, false);

	// Re-attaching a tracked detached node promotes it and clears _detachedTracked
	host.appendChild(r1);
	assert.equal(r1.isConnected, true);
	assert.equal(r1._detachedTracked, false);
	assert.equal(doc.getNodeById(r1.nodeId), r1);

	// Orphan remains retrievable
	assert.equal(doc.getNodeById(orphan.nodeId), orphan);
	assert.equal(orphan._detachedTracked, true);
});
