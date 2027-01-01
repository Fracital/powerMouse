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

test('element-scoped multi-class getElementsByClassName reuses doc cache and stays exact for subtrees, detached roots, and mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	doc.appendChild(main);
	main.appendChild(aside);

	const mainMatches = [];
	const asideMatches = [];
	for (let i = 0; i < 60; i++) {
		const el = doc.createElement('article');
		el.setAttribute('class', i % 3 === 0 ? 'card featured' : 'card');
		if (i < 40) {
			main.appendChild(el);
			if (i % 3 === 0) mainMatches.push(el);
		} else {
			aside.appendChild(el);
			if (i % 3 === 0) {
				mainMatches.push(el);
				asideMatches.push(el);
			}
		}
	}
	// Aside itself matches the multi-class query: included in main's results,
	// excluded from aside's own results.
	aside.setAttribute('class', 'card featured');
	mainMatches.push(aside);

	const mainFound = Array.from(main.getElementsByClassName('featured card'));
	assert.equal(mainFound.length, mainMatches.length);
	assert.equal(mainFound[0], aside);
	assert.equal(doc._classQueryCache.has('featured card'), true);

	const asideFound = Array.from(aside.getElementsByClassName('featured card'));
	assert.equal(asideFound.length, asideMatches.length);
	assert.equal(
		asideFound.every((el, i) => el === asideMatches[i]),
		true,
	);
	assert.equal(asideFound.includes(aside), false);

	// Detached element multi-class query still works accurately.
	const det = doc.createElement('div');
	const d1 = doc.createElement('span');
	d1.setAttribute('class', 'card featured');
	det.appendChild(d1);
	const detFound = Array.from(det.getElementsByClassName('featured card'));
	assert.equal(detFound.length, 1);
	assert.equal(detFound[0], d1);

	// Mutation invalidates cached doc multi-class bucket.
	mainMatches[0].setAttribute('class', 'card');
	assert.equal(
		main.getElementsByClassName('featured card').length,
		mainMatches.length - 1,
	);
});
