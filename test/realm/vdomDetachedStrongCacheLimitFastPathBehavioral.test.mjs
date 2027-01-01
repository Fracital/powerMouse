import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('DETACHED_STRONG_CACHE_LIMIT=512 keeps 400 detached nodes resolvable and promotes cleanly on mount', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument('https://app.example/');
	const frag = doc.createDocumentFragment();
	const created = [];

	for (let i = 0; i < 200; i++) {
		const card = doc.createElement('div');
		const title = doc.createElement('span');
		card.appendChild(title);
		frag.appendChild(card);
		created.push(card, title);
	}

	// all 400 detached nodes remain resolvable via getNodeById
	for (let i = 0; i < created.length; i++) {
		assert.equal(doc.getNodeById(created[i].nodeId), created[i]);
	}

	// mounting promotes them to connected and keeps lookup intact
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	body.appendChild(frag);
	assert.equal(body.children.length, 200);
	assert.equal(created[0].isConnected, true);
	assert.equal(created[399].isConnected, true);
	assert.equal(doc.getNodeById(created[399].nodeId), created[399]);

	// exceeding 512 detached nodes still preserves lookup via WeakRef/fallback
	const overflow = [];
	for (let i = 0; i < 600; i++) {
		overflow.push(doc.createElement('p'));
	}
	assert.equal(doc.getNodeById(overflow[0].nodeId), overflow[0]);
	assert.equal(doc.getNodeById(overflow[599].nodeId), overflow[599]);
});
