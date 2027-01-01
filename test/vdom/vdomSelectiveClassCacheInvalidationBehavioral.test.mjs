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

function makeDoc() {
	const doc = new VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body };
}

describe('src/vdom/VirtualDOM.ts selective _bumpClassCache invalidation', () => {
	test('invalidates affected single and multi-class keys while preserving unrelated entries', () => {
		const { doc, body } = makeDoc();
		const target = doc.createElement('div');
		target.setAttribute('class', 'card');
		const other = doc.createElement('div');
		other.setAttribute('class', 'item-3');
		body.appendChild(target);
		body.appendChild(other);

		assert.equal(doc.getElementsByClassName('card').length, 1);
		assert.equal(doc.getElementsByClassName('alt').length, 0);
		assert.equal(doc.getElementsByClassName('card alt').length, 0);
		assert.equal(doc.getElementsByClassName('item-3').length, 1);

		assert.equal(doc._classQueryCache.has('item-3'), true);
		assert.equal(doc._classQueryCache.has('alt'), true);
		assert.equal(doc._classQueryCache.has('card alt'), true);

		// Adding 'alt' keeps 'card' and 'item-3' cached while dropping 'alt' and 'card alt'.
		target.setAttribute('class', 'card alt');
		assert.equal(doc._classQueryCache.has('item-3'), true);
		assert.equal(doc._classQueryCache.has('card'), true);
		assert.equal(doc._classQueryCache.has('alt'), false);
		assert.equal(doc._classQueryCache.has('card alt'), false);

		assert.equal(doc.getElementsByClassName('card').length, 1);
		assert.equal(doc.getElementsByClassName('alt').length, 1);
		assert.equal(doc.getElementsByClassName('card alt').length, 1);
		assert.equal(doc.getElementsByClassName('item-3').length, 1);

		// Removing class attribute drops 'card', 'alt', 'card alt' while keeping 'item-3'.
		target.removeAttribute('class');
		assert.equal(doc._classQueryCache.has('item-3'), true);
		assert.equal(doc._classQueryCache.has('card'), false);
		assert.equal(doc._classQueryCache.has('alt'), false);
		assert.equal(doc._classQueryCache.has('card alt'), false);
		assert.equal(doc.getElementsByClassName('card').length, 0);
		assert.equal(doc.getElementsByClassName('alt').length, 0);
		assert.equal(doc.getElementsByClassName('card alt').length, 0);
		assert.equal(doc.getElementsByClassName('item-3').length, 1);

		// Duplicate tokens in next must still invalidate the added class token.
		target.setAttribute('class', 'alt alt');
		assert.equal(doc._classQueryCache.has('alt'), false);
		assert.equal(doc._classQueryCache.has('item-3'), true);
		assert.equal(doc.getElementsByClassName('alt').length, 1);
	});
});
