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

test('inserting a text/comment-only DocumentFragment keeps doc selector caches warm while element fragments invalidate', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	for (let i = 0; i < 30; i++) {
		const el = doc.createElement('article');
		el.setAttribute('class', i % 2 === 0 ? 'card featured' : 'card');
		main.appendChild(el);
	}

	assert.equal(doc.getElementsByTagName('article').length, 30);
	assert.equal(doc.getElementsByClassName('featured').length, 15);
	const tagVer = doc._tagCacheVersion;
	const classVer = doc._classCacheVersion;
	const listVer = main._childListVer;

	// Text/comment-only DocumentFragment keeps doc tag/class caches warm.
	const frag = doc.createDocumentFragment();
	frag.appendChild(doc.createTextNode('a'));
	frag.appendChild(doc.createComment('b'));
	main.appendChild(frag);
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);
	assert.ok(main._childListVer > listVer);

	// prepend/before/after with strings also go through DocumentFragment.
	const listVer2 = main._childListVer;
	main.prepend('head');
	main.children[0].after('tail');
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);
	assert.ok(main._childListVer > listVer2);

	// Fragment containing an Element node MUST still invalidate doc caches.
	const elFrag = doc.createDocumentFragment();
	elFrag.appendChild(doc.createTextNode('label'));
	const extra = doc.createElement('article');
	extra.setAttribute('class', 'card featured');
	elFrag.appendChild(extra);
	main.appendChild(elFrag);
	assert.ok(doc._tagCacheVersion > tagVer);
	assert.ok(doc._classCacheVersion > classVer);
	assert.equal(doc.getElementsByTagName('article').length, 31);
	assert.equal(doc.getElementsByClassName('featured').length, 16);
});
