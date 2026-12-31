import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('textContent setter short-circuits identical single VirtualText child', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	root.appendChild(body);
	doc.appendChild(root);

	const el = doc.createElement('div');
	el.textContent = 'hello';
	body.appendChild(el);
	const firstText = el.firstChild;
	assert.equal(doc.getElementsByTagName('div').length, 1);
	assert.equal(doc._tagQueryCache.size, 1);

	// Identical write keeps the same VirtualText node and leaves caches warm.
	el.textContent = 'hello';
	assert.equal(el.firstChild, firstText);
	assert.equal(doc._tagQueryCache.size, 1);

	// Changed write replaces the text node and updates textContent.
	el.textContent = 'world';
	assert.equal(el.textContent, 'world');
	assert.notEqual(el.firstChild, firstText);

	// Empty-to-empty write is also a no-op.
	const empty = doc.createElement('span');
	body.appendChild(empty);
	assert.equal(doc.getElementsByTagName('span').length, 1);
	empty.textContent = '';
	assert.equal(empty.firstChild, null);
	assert.equal(doc._tagQueryCache.size, 1);
});
