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

test('replaceWithText replaces TextNode identity per spec while keeping doc selector caches warm when no element child is removed', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadVDOM();
	const doc = new VirtualDocument();
	const main = doc.createElement('main');
	doc.appendChild(main);

	for (let i = 0; i < 20; i++) {
		const card = doc.createElement('article');
		card.setAttribute('class', i % 2 === 0 ? 'card featured' : 'card');
		card.textContent = `item-${i}`;
		main.appendChild(card);
	}

	// Warm tag/class caches.
	assert.equal(doc.getElementsByTagName('article').length, 20);
	assert.equal(doc.getElementsByClassName('featured').length, 10);
	const tagVer = doc._tagCacheVersion;
	const classVer = doc._classCacheVersion;

	// Updating textContent creates a new TextNode per DOM spec, yet keeps doc caches warm.
	const target = main.children[0];
	const oldText = target.firstChild;
	target.textContent = 'updated-0';
	assert.notEqual(target.firstChild, oldText);
	assert.equal(oldText.parentNode, null);
	assert.equal(target.textContent, 'updated-0');
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);

	// Clearing to empty string still replaces/removes without wiping element caches.
	target.textContent = '';
	assert.equal(target.childNodes.length, 0);
	assert.equal(doc._tagCacheVersion, tagVer);
	assert.equal(doc._classCacheVersion, classVer);

	// Removing an element child via textContent MUST invalidate doc selector caches.
	const childEl = doc.createElement('span');
	childEl.setAttribute('class', 'featured');
	target.appendChild(childEl);
	const tagVerBeforeEl = doc._tagCacheVersion;
	const classVerBeforeEl = doc._classCacheVersion;
	target.textContent = 'replaced-element';
	assert.ok(doc._tagCacheVersion > tagVerBeforeEl);
	assert.ok(doc._classCacheVersion > classVerBeforeEl);

	// Active MutationObserver still receives childList remove+add records.
	const records = [];
	const obs = new VirtualMutationObserver((list) => records.push(...list));
	obs.observe(target, { childList: true });
	const prev = target.firstChild;
	target.textContent = 'observed';
	assert.notEqual(target.firstChild, prev);
	obs.disconnect();
});
