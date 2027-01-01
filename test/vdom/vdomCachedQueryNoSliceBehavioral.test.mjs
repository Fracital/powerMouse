import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseHTMLDocument } = await loadModule('src/vdom/VirtualDOM.ts');

describe('src/vdom/VirtualDOM cached query noCopy fast path', () => {
	test('cold querySelector/element cached reads match exactly while external arrays remain isolated copies', () => {
		const doc = parseHTMLDocument(
			'<html><body><div id="a"><p class="k">1</p><span class="k">2</span></div><div id="b"><p class="k">3</p></div></body></html>',
			'https://example.com/',
		);
		const a = doc.getElementById('a');
		const b = doc.getElementById('b');

		// Cold document-level querySelector seeds cache without mutating it.
		assert.equal(doc.querySelector('.k').textContent, '1');
		assert.equal(doc.querySelector('p').textContent, '1');
		assert.equal(doc._classQueryCache.get('k').length, 3);
		assert.equal(doc._tagQueryCache.get('p').length, 2);

		// Cold element-scoped cached reads (fresh caches).
		doc._classQueryCache.clear();
		doc._tagQueryCache.clear();
		assert.equal(b.querySelector('.k').textContent, '3');
		assert.equal(a.querySelectorAll('p').length, 1);
		assert.equal(doc._classQueryCache.get('k').length, 3);
		assert.equal(doc._tagQueryCache.get('p').length, 2);

		// External getElementsBy* callers still get isolated copies.
		const extClass = doc.getElementsByClassName('k');
		const extTag = doc.getElementsByTagName('p');
		assert.equal(extClass.length, 3);
		assert.equal(extTag.length, 2);
		assert.equal(doc._classQueryCache.get('k').length, 3);
		assert.equal(doc._tagQueryCache.get('p').length, 2);
	});
});
