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

test('combinator qsa cache hits on repeated queries and invalidates on DOM, class, id, and attr mutations', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	const card = doc.createElement('article');
	card.setAttribute('class', 'card featured');
	card.setAttribute('id', 'c1');
	const h2 = doc.createElement('h2');
	const span = doc.createElement('span');
	span.setAttribute('class', 'active');
	span.setAttribute('data-k', '1');
	card.appendChild(h2);
	card.appendChild(span);
	main.appendChild(card);

	assert.equal(main.querySelectorAll('article > span.active').length, 1);
	assert.equal(main.querySelectorAll('article > span.active')[0], span);
	assert.equal(main.querySelectorAll('main > .featured > h2').length, 1);
	assert.equal(main.querySelectorAll('#c1 span[data-k="1"]').length, 1);

	// Class mutation invalidates combinator cache.
	span.setAttribute('class', 'idle');
	assert.equal(main.querySelectorAll('article > span.active').length, 0);
	span.setAttribute('class', 'active');
	assert.equal(main.querySelectorAll('article > span.active').length, 1);

	// Attr mutation invalidates attr-bearing combinator cache.
	span.setAttribute('data-k', '2');
	assert.equal(main.querySelectorAll('#c1 span[data-k="1"]').length, 0);
	span.setAttribute('data-k', '1');
	assert.equal(main.querySelectorAll('#c1 span[data-k="1"]').length, 1);

	// Id mutation invalidates id-bearing combinator cache.
	card.setAttribute('id', 'c2');
	assert.equal(main.querySelectorAll('#c1 span[data-k="1"]').length, 0);
	card.setAttribute('id', 'c1');
	assert.equal(main.querySelectorAll('#c1 span[data-k="1"]').length, 1);

	// Child mutation invalidates combinator cache.
	const span2 = doc.createElement('span');
	span2.setAttribute('class', 'active');
	card.appendChild(span2);
	assert.equal(main.querySelectorAll('article > span.active').length, 2);

	// Detached combinator cache stays coherent on detached child mutation.
	const det = doc.createElement('section');
	const a = doc.createElement('article');
	const s = doc.createElement('span');
	a.appendChild(s);
	det.appendChild(a);
	assert.equal(det.querySelectorAll('article > span').length, 1);
	const s2 = doc.createElement('span');
	a.appendChild(s2);
	assert.equal(det.querySelectorAll('article > span').length, 2);

	// Pseudo-class selectors bypass the cache.
	assert.equal(main.querySelectorAll('article > span:first-child').length, 0);
	assert.equal(main.querySelectorAll('article > h2:first-child').length, 1);
	const p = doc.createElement('p');
	card.insertBefore(p, h2);
	assert.equal(main.querySelectorAll('article > h2:first-child').length, 0);
});
