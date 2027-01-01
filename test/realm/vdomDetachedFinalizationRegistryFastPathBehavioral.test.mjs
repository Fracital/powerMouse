import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('VirtualDocument._flushPendingDetachedNodes registers in FinalizationRegistry without synchronous O(N) deref scan', async () => {
	const src = readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	assert.ok(src.includes('registry?.register(node, id);'));
	assert.equal(src.includes('nextDetachedPruneAt'), false);

	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	// Keep a sample of detached roots alive across >1024 create/append/remove cycles
	const kept = [];
	for (let i = 0; i < 1500; i++) {
		const div = doc.createElement('div');
		div.setAttribute('data-i', String(i));
		body.appendChild(div);
		body.removeChild(div);
		if (i === 0 || i === 512 || i === 1024 || i === 1499) {
			kept.push(div);
		}
	}

	// All live detached nodes must remain reachable via getNodeById
	for (const el of kept) {
		assert.equal(doc.getNodeById(el.nodeId), el);
	}
	// Re-attaching a flushed detached node promotes it back to nodesById
	const reattach = kept[0];
	body.appendChild(reattach);
	assert.equal(reattach.isConnected, true);
	assert.equal(doc.getNodeById(reattach.nodeId), reattach);
});
