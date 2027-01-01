import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHTMLDocument, VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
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

test('parseHTMLDocument and detached innerHTML preserve connectivity, node lookup, and flag restoration', async () => {
	const { parseHTMLDocument, VirtualDocument } = await loadVdom();

	let cards = '';
	for (let i = 0; i < 100; i++) {
		cards += `<article class="card" id="card-${i}"><h2>Title ${i}</h2><p>Body ${i}</p></article>`;
	}
	const html = `<!doctype html><html><body><main>${cards}</main><template><div id="tpl">inside</div></template></body></html>`;

	const doc = parseHTMLDocument(html, 'https://app.example/');
	assert.equal(doc._skipDetachedRegister, false);
	const c0 = doc.getElementById('card-0');
	const c99 = doc.getElementById('card-99');
	assert.ok(c0 && c0.isConnected);
	assert.ok(c99 && c99.isConnected);
	assert.equal(doc.getNodeById(c0.nodeId), c0);
	assert.equal(doc.getNodeById(c99.nodeId), c99);

	// template content remains inert and disconnected
	const tpl = doc.querySelector('template');
	assert.ok(tpl?.content);
	assert.equal(tpl.content.firstElementChild?.id, 'tpl');
	assert.equal(tpl.content.firstElementChild?.isConnected, false);

	// detached root innerHTML keeps _skipDetachedRegister false and stays queryable
	const detachedDoc = new VirtualDocument('https://app.example/');
	const div = detachedDoc.createElement('div');
	div.innerHTML = '<span id="inner">hi</span>';
	assert.equal(detachedDoc._skipDetachedRegister, false);
	assert.equal(div.isConnected, false);
	assert.equal(div.firstElementChild?.id, 'inner');
	assert.equal(
		detachedDoc.getNodeById(div.firstElementChild.nodeId),
		div.firstElementChild,
	);

	// connected root innerHTML restores _skipDetachedRegister and registers nodes
	const main = doc.querySelector('main');
	main.innerHTML = '<section id="fresh"><b id="leaf">ok</b></section>';
	assert.equal(doc._skipDetachedRegister, false);
	const fresh = doc.getElementById('fresh');
	const leaf = doc.getElementById('leaf');
	assert.ok(fresh?.isConnected && leaf?.isConnected);
	assert.equal(doc.getNodeById(leaf.nodeId), leaf);
});
