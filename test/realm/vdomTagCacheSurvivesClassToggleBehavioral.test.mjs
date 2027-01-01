import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('className mutation keeps _tagQueryCache warm while invalidating _classQueryCache', async () => {
	const { VirtualDocument } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.test/' });
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const divs = [];
	for (let i = 0; i < 10; i++) {
		const el = doc.createElement('div');
		el.className = i % 2 === 0 ? 'even' : 'odd';
		body.appendChild(el);
		divs.push(el);
	}

	// Prime both caches
	assert.equal(doc.getElementsByTagName('div').length, 10);
	assert.equal(doc.getElementsByClassName('even').length, 5);
	const cachedTagArr = doc._tagQueryCache.get('div');
	assert.ok(Array.isArray(cachedTagArr));
	assert.equal(doc._classQueryCache.has('even'), true);

	// Toggling className clears class cache, preserves tag cache identity
	divs[0].className = 'odd';
	assert.equal(doc._tagQueryCache.get('div'), cachedTagArr);
	assert.equal(doc._classQueryCache.has('even'), false);
	assert.equal(doc.getElementsByTagName('div').length, 10);
	assert.equal(doc.getElementsByClassName('even').length, 4);

	// Removing class attribute also preserves tag cache identity
	divs[1].removeAttribute('class');
	assert.equal(doc._tagQueryCache.get('div'), cachedTagArr);
	assert.equal(doc.getElementsByClassName('odd').length, 5);

	// Tree mutation still invalidates tag cache
	const extra = doc.createElement('div');
	body.appendChild(extra);
	assert.equal(doc._tagQueryCache.has('div'), false);
	assert.equal(doc.getElementsByTagName('div').length, 11);
});
