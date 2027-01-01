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

test('inserting and removing Text or Comment nodes keeps doc selector caches warm while preserving element invalidation', async () => {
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

	// Appending, inserting before, and removing Text and Comment nodes must keep
	// doc tag/class caches warm while still bumping _childListVer.
	const txt = doc.createTextNode('hello');
	const cmt = doc.createComment('note');
	main.appendChild(txt);
	main.insertBefore(cmt, txt);
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);
	assert.ok(main._childListVer > listVer);
	assert.equal(doc.getElementsByTagName('article').length, 30);
	assert.equal(doc.getElementsByClassName('featured').length, 15);

	main.removeChild(txt);
	main.removeChild(cmt);
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);

	// Inserting and removing an Element node MUST still invalidate doc caches.
	const extra = doc.createElement('article');
	extra.setAttribute('class', 'card featured');
	main.appendChild(extra);
	assert.ok(doc._tagCacheVersion > tagVer);
	assert.ok(doc._classCacheVersion > classVer);
	assert.equal(doc.getElementsByTagName('article').length, 31);
	assert.equal(doc.getElementsByClassName('featured').length, 16);

	const tagVer2 = doc._tagCacheVersion;
	main.removeChild(extra);
	assert.ok(doc._tagCacheVersion > tagVer2);
	assert.equal(doc.getElementsByTagName('article').length, 30);
});
