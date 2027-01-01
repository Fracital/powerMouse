import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('template.content.cloneNode(true) registers only the detached fragment root in detachedNodesById', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const tpl = doc.createElement('template');
	tpl.innerHTML =
		'<div class="card"><h3>Title</h3><p>Body</p><span>One</span><span>Two</span></div>';
	const tplDoc = tpl.content.ownerDocument;
	tplDoc._flushPendingDetachedNodes();

	const beforeCount = tplDoc.detachedNodesById.size;
	const cloned = tpl.content.cloneNode(true);
	const afterCount = tplDoc.detachedNodesById.size;

	assert.equal(afterCount - beforeCount, 1);
	assert.equal(tplDoc.getNodeById(cloned.nodeId), cloned);
	const card = cloned.querySelector('.card');
	assert.ok(card);
	assert.equal(tplDoc.getNodeById(card.nodeId), card);
	assert.equal(cloned.querySelectorAll('span').length, 2);

	// Source template content stays intact.
	assert.equal(tpl.content.childNodes.length, 1);
	assert.equal(tpl.content.querySelector('h3')?.textContent, 'Title');
});
