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

describe('src/vdom/VirtualDOM.ts root-only detached WeakRef registration', () => {
	it('registers only detached subtree roots after deep cloneNode while keeping child getNodeById working', async () => {
		const { VirtualDocument } = await loadVirtualDOM();
		const doc = new VirtualDocument({ url: 'https://example.test/' });
		doc.parseHTML('<html><body></body></html>');

		const section = doc.createElement('section');
		for (let i = 0; i < 20; i++) {
			const div = doc.createElement('div');
			const span = doc.createElement('span');
			span.textContent = `s-${i}`;
			div.appendChild(span);
			section.appendChild(div);
		}
		doc.body.appendChild(section);
		doc._flushPendingDetachedNodes();

		const beforeCount = doc.detachedNodesById.size;
		const cloned = section.cloneNode(true);
		const afterCount = doc.detachedNodesById.size;

		// Only the single detached root should be added to detachedNodesById.
		assert.equal(doc._inHtmlParseDepth, 0);
		assert.equal(doc.detachedStrongFallback.size, 0);
		assert.equal(afterCount - beforeCount, 1);
		assert.equal(doc.getNodeById(cloned.nodeId), cloned);

		// Child lookup inside the detached subtree still resolves via root traversal.
		const nestedSpan = cloned.firstElementChild.firstElementChild;
		assert.equal(doc.getNodeById(nestedSpan.nodeId), nestedSpan);

		// Attaching the clone promotes root and descendants into nodesById.
		doc.body.appendChild(cloned);
		assert.equal(doc.getNodeById(cloned.nodeId), cloned);
		assert.equal(doc.nodesById.get(nestedSpan.nodeId), nestedSpan);
		assert.equal(doc.detachedNodesById.has(cloned.nodeId), false);
	});
});
