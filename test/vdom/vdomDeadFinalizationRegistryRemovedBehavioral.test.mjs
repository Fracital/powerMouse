import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
	);
}

test('VirtualDocument omits dead FinalizationRegistry while keeping detached lookup, adoptNode, and dispose clean', async () => {
	const src = fs.readFileSync(
		path.join(process.cwd(), 'src/vdom/VirtualDOM.ts'),
		'utf8',
	);
	assert.doesNotMatch(src, /detachedRegistry/);

	const { VirtualDocument } = await loadVDOM();
	const docA = new VirtualDocument('https://a.example/');
	const docB = new VirtualDocument('https://b.example/');
	assert.equal('detachedRegistry' in docA, false);

	const rootA = docA.createElement('div');
	docA.appendChild(rootA);
	const detached = docA.createTextNode('hello');
	assert.equal(docA.getNodeById(detached.nodeId), detached);

	rootA.appendChild(detached);
	assert.equal(detached.isConnected, true);
	assert.equal(docA.getNodeById(detached.nodeId), detached);

	const oldId = detached.nodeId;
	const adopted = docB.adoptNode(detached);
	assert.equal(adopted, detached);
	assert.equal(docA.getNodeById(oldId), null);
	assert.equal(docB.getNodeById(adopted.nodeId), adopted);

	docA.dispose();
	docB.dispose();
	assert.equal(docB.detachedNodesById.size, 0);
	assert.equal(docB.detachedStrongFallback.size, 0);
});
