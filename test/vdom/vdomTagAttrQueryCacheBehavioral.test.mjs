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

test('tag[attr] and tag[attr=val] populate and reuse _attrQueryCache in querySelector and querySelectorAll', async () => {
	const { parseHTMLDocument } = await loadVirtualDOM();
	const doc = parseHTMLDocument(
		`<!doctype html><html><body>
			<div id="wrap">
				<span data-id="40" id="s1">span</span>
				<article data-id="40" id="a1">one</article>
				<article data-id="41" id="a2">two</article>
			</div>
			<article data-id="40" id="a3">three</article>
			<p data-id="40" id="p1">para</p>
			<svg><linearGradient data-id="40" id="lg1"></linearGradient></svg>
		</body></html>`,
		'https://example.test/',
	);

	// Populate cache through a tag-qualified query.
	const hit1 = doc.querySelectorAll('article[data-id="40"]');
	assert.deepEqual(
		hit1.map((el) => el.id),
		['a1', 'a3'],
	);
	assert.ok(doc._attrQueryCache.has('data-id\x0040'));
	hit1.length = 0; // static snapshot must not affect cache

	// Reuse cached entries across tag-qualified, tag-free, querySelector, and element-scoped queries.
	assert.deepEqual(
		doc.querySelectorAll('article[data-id="40"]').map((el) => el.id),
		['a1', 'a3'],
	);
	assert.deepEqual(
		doc.querySelectorAll('[data-id="40"]').map((el) => el.id),
		['s1', 'a1', 'a3', 'p1', 'lg1'],
	);
	assert.equal(doc.querySelector('article[data-id="40"]')?.id, 'a1');
	assert.equal(doc.querySelector('p[data-id="40"]')?.id, 'p1');
	assert.equal(doc.querySelector('section[data-id="40"]'), null);
	// Case-sensitive SVG localName stays exact (SelectorEngine checks el.localName === compound.tag).
	assert.equal(doc.querySelector('lineargradient[data-id="40"]'), null);

	const wrap = doc.getElementById('wrap');
	assert.deepEqual(
		wrap.querySelectorAll('article[data-id="40"]').map((el) => el.id),
		['a1'],
	);
	assert.equal(wrap.querySelector('article[data-id="40"]')?.id, 'a1');
	assert.equal(wrap.querySelector('p[data-id="40"]'), null);

	// Presence queries reuse cache too.
	assert.deepEqual(
		doc.querySelectorAll('article[data-id]').map((el) => el.id),
		['a1', 'a2', 'a3'],
	);

	// Attribute mutation invalidates cache immediately.
	doc.getElementById('a1').setAttribute('data-id', '99');
	assert.deepEqual(
		doc.querySelectorAll('article[data-id="40"]').map((el) => el.id),
		['a3'],
	);
	assert.equal(doc.querySelector('article[data-id="40"]')?.id, 'a3');
});
