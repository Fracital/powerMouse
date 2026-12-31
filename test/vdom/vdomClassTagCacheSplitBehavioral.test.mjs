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

test('class mutations invalidate _classQueryCache without clearing _tagQueryCache', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	root.appendChild(body);
	doc.appendChild(root);
	const div = doc.createElement('div');
	div.className = 'alpha';
	body.appendChild(div);

	assert.equal(doc.getElementsByTagName('div').length, 1);
	assert.equal(doc.getElementsByClassName('alpha').length, 1);
	assert.equal(doc._tagQueryCache.size, 1);
	assert.equal(doc._classQueryCache.size, 1);

	// Updating class clears _classQueryCache while keeping _tagQueryCache warm.
	div.className = 'beta';
	assert.equal(doc._tagQueryCache.size, 1);
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc.getElementsByClassName('alpha').length, 0);
	assert.equal(doc.getElementsByClassName('beta').length, 1);

	// Removing class also preserves _tagQueryCache.
	div.removeAttribute('class');
	assert.equal(doc._tagQueryCache.size, 1);
	assert.equal(doc._classQueryCache.size, 0);

	// Structural DOM mutation clears both caches.
	const div2 = doc.createElement('div');
	body.appendChild(div2);
	assert.equal(doc._tagQueryCache.size, 0);
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc.getElementsByTagName('div').length, 2);
});
