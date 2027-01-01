import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const entry = path.resolve('src/vdom/VirtualDOM.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/VirtualDOM.ts transient detached node buffer', () => {
	it('avoids WeakRef registration on transient create/append and bounds strong buffer', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		doc.parseHTML('<html><body></body></html>');

		const el = doc.createElement('div');
		assert.equal(doc.detachedStrongFallback.get(el.nodeId), el);
		assert.equal(doc.detachedNodesById.has(el.nodeId), false);
		assert.equal(doc.getNodeById(el.nodeId), el);

		doc.body.appendChild(el);
		assert.equal(doc.detachedStrongFallback.has(el.nodeId), false);
		assert.equal(doc.nodesById.get(el.nodeId), el);
		assert.equal(doc.getNodeById(el.nodeId), el);

		// Creating more than DETACHED_STRONG_CACHE_LIMIT (128) detached nodes
		// flushes the oldest entries into detachedNodesById cleanly.
		const created = [];
		for (let i = 0; i < 140; i++) {
			created.push(doc.createElement('span'));
		}
		assert.equal(doc.detachedStrongFallback.size, 128);
		assert.ok(doc.detachedNodesById.size >= 12);
		for (const node of created) {
			assert.equal(doc.getNodeById(node.nodeId), node);
		}
	});
});
