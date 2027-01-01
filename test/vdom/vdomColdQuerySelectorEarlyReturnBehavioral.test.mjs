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

describe('src/vdom/VirtualDOM cold querySelector early-return', () => {
	test('returns first match without populating cache, caches empty misses, and uses warm caches', () => {
		const doc = parseHTMLDocument(
			'<html><body><main><article class="card" data-i="0"><h2>A</h2></article><article class="card" data-i="1"><h2>B</h2></article></main></body></html>',
			'https://example.com/',
		);

		// Cold hits return first match without building full class/tag cache arrays.
		assert.equal(doc.querySelector('.card').getAttribute('data-i'), '0');
		assert.equal(doc.querySelector('h2').textContent, 'A');
		assert.equal(doc._classQueryCache.has('card'), false);
		assert.equal(doc._tagQueryCache.has('h2'), false);

		// Cold misses cache empty array so repeated misses stay O(1).
		assert.equal(doc.querySelector('.missing'), null);
		assert.equal(doc.querySelector('missingtag'), null);
		assert.deepEqual(doc._classQueryCache.get('missing'), []);
		assert.deepEqual(doc._tagQueryCache.get('missingtag'), []);

		// Once querySelectorAll seeds cache, querySelector uses it directly.
		assert.equal(doc.querySelectorAll('.card').length, 2);
		assert.equal(doc._classQueryCache.get('card').length, 2);
		assert.equal(doc.querySelector('.card').getAttribute('data-i'), '0');
	});
});
