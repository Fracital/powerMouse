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

test('element getElementsByTagName(*) caches per _tagCacheVersion and isStrictDescendant filters exact subtrees', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	const aside = doc.createElement('aside');
	doc.appendChild(main);
	main.appendChild(aside);

	for (let i = 0; i < 40; i++) {
		const el = doc.createElement('article');
		el.setAttribute('class', i % 2 === 0 ? 'card' : 'other');
		if (i < 25) main.appendChild(el);
		else aside.appendChild(el);
	}

	// Element wildcard '*' excludes root itself and caches across repeated calls.
	const allMain = Array.from(main.getElementsByTagName('*'));
	assert.equal(allMain.length, 41);
	assert.equal(allMain.includes(main), false);
	assert.equal(allMain[0], aside);

	// Copy isolation: mutating returned array does not corrupt the cache.
	allMain.pop();
	assert.equal(main.getElementsByTagName('*').length, 41);

	// Subtree filtering via inlined _parentNode walk stays exact for tags/classes.
	const asideCards = Array.from(aside.getElementsByClassName('card'));
	assert.equal(asideCards.length, 7);
	assert.equal(aside.getElementsByTagName('*').length, 15);
	assert.equal(aside.querySelector('.card'), asideCards[0]);

	// Mutation invalidates element wildcard cache cleanly.
	aside.appendChild(doc.createElement('span'));
	assert.equal(aside.getElementsByTagName('*').length, 16);
	assert.equal(main.getElementsByTagName('*').length, 42);

	// Detached element wildcard query never serves stale data.
	const det = doc.createElement('div');
	assert.equal(det.getElementsByTagName('*').length, 0);
	det.appendChild(doc.createElement('p'));
	assert.equal(det.getElementsByTagName('*').length, 1);
});
