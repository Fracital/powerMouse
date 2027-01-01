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

describe('src/vdom/VirtualDOM.ts querySelector class and tag cache', () => {
	test('caches both hits and misses for single-class and single-tag queries on VirtualDocument', () => {
		const { doc, body } = makeDoc();
		const a = doc.createElement('span');
		a.setAttribute('class', 'target');
		body.appendChild(a);

		assert.equal(doc.querySelector('.missing'), null);
		assert.equal(doc._classQueryCache.has('missing'), true);
		assert.equal(doc._classQueryCache.get('missing').length, 0);
		assert.equal(doc.querySelector('.missing'), null);

		assert.equal(doc.querySelector('.target'), a);
		assert.equal(doc._classQueryCache.has('target'), true);
		assert.equal(doc.querySelector('.target'), a);

		assert.equal(doc.querySelector('article'), null);
		assert.equal(doc._tagQueryCache.has('article'), true);
		assert.equal(doc.querySelector('span'), a);
		assert.equal(doc._tagQueryCache.has('span'), true);

		// Adding a matching element invalidates the cached miss.
		const late = doc.createElement('div');
		late.setAttribute('class', 'missing');
		body.appendChild(late);
		assert.equal(doc.querySelector('.missing'), late);
	});
});
