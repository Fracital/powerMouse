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

test('multi-class-only and compound qsa use and populate caches while staying coherent across mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const a = doc.createElement('article');
	a.setAttribute('class', 'card featured');
	a.setAttribute('data-h', '0');
	const b = doc.createElement('article');
	b.setAttribute('class', 'card');
	b.setAttribute('data-h', '1');
	const c = doc.createElement('div');
	c.setAttribute('class', 'card featured');
	c.setAttribute('data-h', '0');
	main.appendChild(a);
	main.appendChild(b);
	main.appendChild(c);

	const multi = main.querySelectorAll('.card.featured');
	assert.equal(multi.length, 2);
	assert.equal(multi[0], a);
	assert.equal(multi[1], c);

	// Compound queries populate doc._classQueryCache / doc._tagQueryCache on cold miss.
	const cardAttr = main.querySelectorAll('.card[data-h="0"]');
	assert.equal(cardAttr.length, 2);
	assert.equal(cardAttr[0], a);
	assert.equal(cardAttr[1], c);
	assert.ok(doc._classQueryCache.has('card'));

	const artFeat = main.querySelectorAll('article.featured');
	assert.equal(artFeat.length, 1);
	assert.equal(artFeat[0], a);
	assert.ok(doc._classQueryCache.has('featured'));

	// Mutations invalidate cleanly.
	b.setAttribute('class', 'card featured');
	assert.equal(main.querySelectorAll('.card.featured').length, 3);
	assert.equal(main.querySelectorAll('article.featured').length, 2);

	// Detached multi-class-only query matches exact set and updates on mutation.
	const det = doc.createElement('section');
	const d1 = doc.createElement('div');
	d1.setAttribute('class', 'card featured');
	const d2 = doc.createElement('div');
	d2.setAttribute('class', 'card');
	det.appendChild(d1);
	det.appendChild(d2);
	assert.equal(det.querySelectorAll('.card.featured').length, 1);
	d2.setAttribute('class', 'card featured');
	assert.equal(det.querySelectorAll('.card.featured').length, 2);
});
