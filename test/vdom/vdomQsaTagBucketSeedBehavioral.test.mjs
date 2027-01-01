import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('large tag-bucket querySelectorAll seeds _tagClassCache without polluting _classQueryCache and invalidates cleanly', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	// Add non-article elements with class 'card' to prove _classQueryCache is never polluted.
	const divCard = doc.createElement('div');
	divCard.setAttribute('class', 'card');
	main.appendChild(divCard);

	const articlesFeatured = [];
	for (let i = 0; i < 120; i++) {
		const el = doc.createElement('article');
		if (i % 4 === 0) {
			el.setAttribute('class', 'card featured');
			articlesFeatured.push(el);
		} else {
			el.setAttribute('class', 'card');
		}
		main.appendChild(el);
	}

	// Warm tag cache FIRST (so querySelectorAll takes the tag-bucket branch).
	assert.equal(doc.getElementsByTagName('article').length, 120);
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc._tagClassCache.size, 0);

	// First multi-class qsa over the 120-node tag bucket seeds _tagClassCache only.
	const r1 = doc.querySelectorAll('article.card.featured');
	assert.deepEqual(Array.from(r1), articlesFeatured);
	assert.equal(doc._classQueryCache.size, 0);
	assert.equal(doc._tagClassCache.has('article\0card'), true);
	assert.equal(doc._tagClassCache.has('article\0featured'), true);
	assert.equal(doc._tagClassCache.get('article\0featured').length, 30);

	// getElementsByClassName('card') still includes the <div> (121 total, not 120).
	assert.equal(doc.getElementsByClassName('card').length, 121);

	// Repeated query and scoped element query stay accurate.
	assert.deepEqual(
		Array.from(doc.querySelectorAll('article.card.featured')),
		articlesFeatured,
	);
	assert.deepEqual(
		Array.from(main.querySelectorAll('article.card.featured')),
		articlesFeatured,
	);

	// Class mutation invalidates _tagClassCache cleanly.
	articlesFeatured[0].setAttribute('class', 'card');
	assert.equal(doc._tagClassCache.size, 0);
	assert.equal(doc.querySelectorAll('article.card.featured').length, 29);

	// Adding a new matching article invalidates _tagClassCache cleanly.
	const extra = doc.createElement('article');
	extra.setAttribute('class', 'card featured');
	main.appendChild(extra);
	assert.equal(doc.querySelectorAll('article.card.featured').length, 30);
});
