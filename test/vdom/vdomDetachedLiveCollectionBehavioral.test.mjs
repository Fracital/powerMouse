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

test('live HTMLCollections on detached elements stay fresh across appendChild, insertBefore, fragment insert, and removeChild without clearing doc query caches', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const liveRoot = doc.createElement('main');
	doc.appendChild(liveRoot);
	const seed = doc.createElement('span');
	seed.setAttribute('class', 'item');
	liveRoot.appendChild(seed);

	// Warm document-level caches.
	const docSpans = doc.getElementsByTagName('span');
	const docItems = doc.getElementsByClassName('item');
	assert.equal(docSpans.length, 1);
	assert.equal(docItems.length, 1);
	const tagVer = doc._tagCacheVersion;

	// Detached element live collections.
	const dRoot = doc.createElement('div');
	const dSpans = dRoot.getElementsByTagName('span');
	const dItems = dRoot.getElementsByClassName('item');
	assert.equal(dSpans.length, 0);
	assert.equal(dItems.length, 0);

	// appendChild
	const s1 = doc.createElement('span');
	s1.setAttribute('class', 'item');
	dRoot.appendChild(s1);
	assert.equal(dSpans.length, 1);
	assert.equal(dItems.length, 1);

	// insertBefore
	const s2 = doc.createElement('span');
	s2.setAttribute('class', 'item');
	dRoot.insertBefore(s2, s1);
	assert.equal(dSpans.length, 2);
	assert.equal(dSpans[0], s2);
	assert.equal(dItems.length, 2);

	// fragment append
	const frag = doc.createDocumentFragment();
	const s3 = doc.createElement('span');
	frag.appendChild(s3);
	dRoot.appendChild(frag);
	assert.equal(dSpans.length, 3);
	assert.equal(dItems.length, 2);

	// removeChild
	dRoot.removeChild(s2);
	assert.equal(dSpans.length, 2);
	assert.equal(dItems.length, 1);

	// Document-level tag cache version remains untouched by detached child-list mutations.
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(docSpans.length, 1);
	assert.equal(docItems.length, 1);

	// Connecting dRoot into liveRoot keeps both detached and doc collections accurate.
	liveRoot.appendChild(dRoot);
	assert.equal(docSpans.length, 3);
	assert.equal(docItems.length, 2);
	assert.equal(dSpans.length, 2);
});
