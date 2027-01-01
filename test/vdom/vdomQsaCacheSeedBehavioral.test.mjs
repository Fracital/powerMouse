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

describe('src/vdom/VirtualDOM querySelectorAllIn cache seeding', () => {
	test('seeds _tagQueryCache and _classQueryCache only from querySelectorAllIn and invalidates on DOM mutations', () => {
		const card = (i) =>
			`<article class="card${i % 10 === 0 ? ' featured' : ''}" data-i="${i}"><h2>H ${i}</h2><a class="btn-primary" href="/p/${i}">go</a></article>`;
		const html = `<html><body><main>${Array.from({ length: 50 }, (_, i) => card(i)).join('')}</main></body></html>`;
		const doc = parseHTMLDocument(html, 'https://example.com/');

		// querySelector must NOT seed caches (early-returns on first match).
		assert.ok(doc.querySelector('article.card.featured'));
		assert.equal(doc._tagQueryCache.has('article'), false);
		assert.equal(doc._classQueryCache.has('card'), false);
		assert.equal(doc._classQueryCache.has('featured'), false);

		// querySelectorAll seeds complete document-order tag and class buckets.
		const first = doc.querySelectorAll('article.card.featured');
		assert.equal(first.length, 5);
		assert.equal(doc._tagQueryCache.get('article').length, 50);
		assert.equal(doc._classQueryCache.get('card').length, 50);
		assert.equal(doc._classQueryCache.get('featured').length, 5);

		// Repeated calls match exact document order and getElementsBy* parity.
		assert.deepEqual(
			doc
				.querySelectorAll('article.card.featured')
				.map((el) => el.getAttribute('data-i')),
			['0', '10', '20', '30', '40'],
		);
		assert.equal(doc.getElementsByClassName('featured').length, 5);
		assert.equal(doc.getElementsByTagName('article').length, 50);

		// Mutating class invalidates caches and subsequent qsa reflects the change.
		const item5 = doc.querySelector('article[data-i="5"]');
		item5.classList.add('featured');
		assert.deepEqual(
			doc
				.querySelectorAll('article.card.featured')
				.map((el) => el.getAttribute('data-i')),
			['0', '5', '10', '20', '30', '40'],
		);

		// Appending a new matching element invalidates caches too.
		const extra = doc.createElement('article');
		extra.setAttribute('class', 'card featured');
		extra.setAttribute('data-i', '99');
		doc.querySelector('main').appendChild(extra);
		assert.deepEqual(
			doc
				.querySelectorAll('article.card.featured')
				.map((el) => el.getAttribute('data-i')),
			['0', '5', '10', '20', '30', '40', '99'],
		);
	});
});
