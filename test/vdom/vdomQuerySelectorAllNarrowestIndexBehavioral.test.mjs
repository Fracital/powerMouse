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

test('querySelectorAllIn seeds compound, descendant, id, and element-scoped queries from the narrowest index in tree order', async () => {
	const mod = await loadVirtualDOM();
	const cards = [];
	for (let i = 0; i < 40; i++) {
		const extra = i === 10 || i === 31 ? ' rare' : '';
		const idAttr = i === 22 ? ' id="special"' : '';
		cards.push(
			`<section class="card" data-c="${i}"><a class="btn${extra}"${idAttr} data-i="${i}">link</a></section>`,
		);
	}
	const doc = mod.parseHTMLDocument(
		`<!doctype html><html><body><div id="wrap">${cards.join('')}</div></body></html>`,
		'https://example.test/',
	);

	// Warm caches for tag/class.
	assert.equal(doc.querySelectorAll('.btn').length, 40);
	assert.equal(doc.querySelectorAll('.rare').length, 2);
	assert.equal(doc.querySelectorAll('a').length, 40);
	assert.equal(doc.querySelectorAll('.missing').length, 0);

	// Skewed compound selectors in both class orders match exact tree order.
	const r1 = doc.querySelectorAll('a.btn.rare');
	const r2 = doc.querySelectorAll('a.rare.btn');
	assert.deepEqual(
		r1.map((el) => el.getAttribute('data-i')),
		['10', '31'],
	);
	assert.deepEqual(
		r2.map((el) => el.getAttribute('data-i')),
		['10', '31'],
	);

	// Zero-match cached class returns empty immediately.
	assert.deepEqual(doc.querySelectorAll('a.btn.missing'), []);

	// ID-seeded compound selector.
	assert.deepEqual(
		doc
			.querySelectorAll('a#special.btn')
			.map((el) => el.getAttribute('data-i')),
		['22'],
	);

	// Document- and element-scoped descendant queries.
	assert.equal(doc.querySelectorAll('section.card a.btn').length, 40);
	const card10 = doc.querySelectorAll('section.card')[10];
	assert.deepEqual(
		card10
			.querySelectorAll('a.btn.rare')
			.map((el) => el.getAttribute('data-i')),
		['10'],
	);
	// Per DOM spec, un-scoped descendant selectors still match descendants whose
	// ancestor is the query root itself; :scope restricts the ancestor to the subtree.
	assert.deepEqual(
		card10
			.querySelectorAll('section.card a.btn')
			.map((el) => el.getAttribute('data-i')),
		['10'],
	);
	assert.deepEqual(card10.querySelectorAll(':scope section.card a.btn'), []);
	// Elements outside card10's subtree are excluded even with a warm doc cache.
	assert.deepEqual(
		card10.querySelectorAll('a.rare').map((el) => el.getAttribute('data-i')),
		['10'],
	);

	// Mutation invalidation keeps index-seeded results accurate.
	const a5 = doc.querySelectorAll('a.btn')[5];
	a5.classList.add('rare');
	assert.deepEqual(
		doc.querySelectorAll('a.btn.rare').map((el) => el.getAttribute('data-i')),
		['5', '10', '31'],
	);
});
