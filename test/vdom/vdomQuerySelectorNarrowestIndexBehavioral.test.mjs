import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('querySelectorIn picks the narrowest cached index across ids, classes, and tag', async () => {
	const { parseHTMLDocument } = await loadVirtualDOM();
	const cards = Array.from(
		{ length: 40 },
		(_, i) =>
			`<article class="card-elevated" id="c${i}"><h2 class="title">Card ${i}</h2></article>`,
	).join('\n');
	const doc = parseHTMLDocument(
		`<!doctype html><html><body>
			${cards}
			<div class="card-elevated featured" id="hero">Hero</div>
			<article class="card-elevated featured" id="promo">Promo</article>
			<svg><linearGradient class="grad" id="g1"></linearGradient></svg>
		</body></html>`,
		'https://example.test/',
	);

	// Warm broad class, narrow class, and tag caches.
	assert.equal(doc.querySelectorAll('.card-elevated').length, 42);
	assert.equal(doc.querySelectorAll('.featured').length, 2);
	assert.equal(doc.querySelectorAll('div').length, 1);

	// Picks narrowest index (div=1 or .featured=2) instead of .card-elevated=42.
	assert.equal(doc.querySelector('div.card-elevated.featured')?.id, 'hero');
	assert.equal(
		doc.querySelector('article.card-elevated.featured')?.id,
		'promo',
	);
	assert.equal(doc.querySelector('span.card-elevated.featured'), null);
	// Missing id returns null directly without scanning.
	assert.equal(doc.querySelector('#does-not-exist.card-elevated'), null);
	// Matches SelectorEngine.ts exact el.localName === compound.tag semantics.
	assert.equal(doc.querySelector('lineargradient.grad'), null);
	assert.equal(doc.querySelector('.grad')?.id, 'g1');

	// Empty class cache short-circuits cleanly.
	assert.equal(doc.querySelectorAll('.never-present').length, 0);
	assert.equal(doc.querySelector('div.card-elevated.never-present'), null);
});
