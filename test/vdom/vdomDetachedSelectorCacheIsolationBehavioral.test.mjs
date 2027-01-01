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

test('detached cloneNode, appendChild, fragment insert, and removeChild preserve doc selector cache while bumping fragmentIdCacheVer', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	for (let i = 0; i < 20; i++) {
		const card = doc.createElement('article');
		card.setAttribute('class', i % 2 === 0 ? 'card featured' : 'card');
		main.appendChild(card);
	}

	// Warm tag/class/attr caches.
	assert.equal(doc.querySelectorAll('article.card.featured').length, 10);
	assert.equal(doc.getElementsByTagName('article').length, 20);
	assert.equal(doc.getElementsByClassName('featured').length, 10);

	const tagVer = doc._tagCacheVersion;
	const classVer = doc._classCacheVersion;
	const fragVer = doc._fragmentIdCacheVer;

	// Detached cloneNode(true) must not invalidate doc selector cache versions.
	const cloned = main.cloneNode(true);
	assert.equal(cloned.children.length, 20);
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);

	// Detached single-node appendChild, fragment insert, and removeChild bump
	// _fragmentIdCacheVer but preserve doc tag/class query caches.
	const detached = doc.createElement('div');
	const child = doc.createElement('span');
	child.setAttribute('id', 'f1');
	detached.appendChild(child);
	const frag = doc.createDocumentFragment();
	const fragChild = doc.createElement('p');
	fragChild.setAttribute('id', 'f2');
	frag.appendChild(fragChild);
	detached.appendChild(frag);
	detached.removeChild(child);

	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);
	assert.ok(doc._fragmentIdCacheVer > fragVer);

	// DocumentFragment.getElementById stays accurate after detached mutation.
	const checkFrag = doc.createDocumentFragment();
	const a = doc.createElement('div');
	a.setAttribute('id', 'target');
	checkFrag.appendChild(a);
	assert.equal(checkFrag.getElementById('target'), a);
	checkFrag.removeChild(a);
	assert.equal(checkFrag.getElementById('target'), null);

	// Connected mutations still invalidate the document selector caches.
	const live = doc.createElement('article');
	live.setAttribute('class', 'card featured');
	main.appendChild(live);
	assert.ok(doc._tagCacheVersion > tagVer);
	assert.ok(doc._classCacheVersion > classVer);
	assert.equal(doc.querySelectorAll('article.card.featured').length, 11);
});
