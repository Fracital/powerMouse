import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts shadow root connect/demote and adoptedStyleSheets hook behavioral', () => {
	test('shadow root promotes on host connect, demotes on disconnect, and tracks _shadowRoots', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });
		const child = doc.createElement('span');
		sr.appendChild(child);

		assert.equal(doc._shadowRoots.has(sr), false);
		assert.equal(doc.nodesById.has(sr.nodeId), false);
		assert.equal(doc.nodesById.has(child.nodeId), false);
		assert.equal(doc.getNodeById(sr.nodeId), sr);

		doc.appendChild(host);
		assert.equal(doc._shadowRoots.has(sr), true);
		assert.equal(doc.nodesById.has(sr.nodeId), true);
		assert.equal(doc.nodesById.has(child.nodeId), true);

		host.remove();
		assert.equal(doc._shadowRoots.has(sr), false);
		assert.equal(doc.nodesById.has(sr.nodeId), false);
		assert.equal(doc.nodesById.has(child.nodeId), false);
		assert.equal(doc.getNodeById(sr.nodeId), sr);
	});

	test('setShadowAdoptedStyleSheetsHook registers and clears change listener', () => {
		const doc = new VirtualDocument();
		const host = doc.createElement('div');
		const sr = host.attachShadow({ mode: 'open' });

		const seen = [];
		doc.setShadowAdoptedStyleSheetsHook((root) => seen.push(root));
		sr.adoptedStyleSheets.push({ id: 1 });
		assert.deepEqual(seen, [sr]);

		doc.setShadowAdoptedStyleSheetsHook(null);
		sr.adoptedStyleSheets.push({ id: 2 });
		assert.deepEqual(seen, [sr]);
	});
});
