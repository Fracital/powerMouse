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

test('attribute-only selector cache handles exact, presence, miss, snapshots, subtree scoping, and invalidation', async () => {
	const { parseHTMLDocument } = await loadVirtualDOM();
	const doc = parseHTMLDocument(
		`<!doctype html><html><body>
			<div id="a">
				<span data-idx="5" data-case="AbC" id="s1">one</span>
				<span data-idx="6" id="s2">two</span>
			</div>
			<div id="b">
				<span data-idx="5" id="s3">three</span>
				<p id="p1">plain</p>
			</div>
		</body></html>`,
		'https://example.test/',
	);

	// Populate and reuse exact, presence, and zero-match caches.
	const hit1 = doc.querySelectorAll('[data-idx="5"]');
	assert.deepEqual(
		hit1.map((el) => el.id),
		['s1', 's3'],
	);
	hit1.length = 0; // static snapshot mutation must not affect cache
	assert.deepEqual(
		doc.querySelectorAll('[data-idx="5"]').map((el) => el.id),
		['s1', 's3'],
	);
	assert.deepEqual(
		doc.querySelectorAll('[data-idx]').map((el) => el.id),
		['s1', 's2', 's3'],
	);
	assert.deepEqual(doc.querySelectorAll('[data-idx="999"]'), []);

	// querySelector and element-scoped queries reuse cached lists accurately.
	assert.equal(doc.querySelector('[data-idx="5"]')?.id, 's1');
	const divA = doc.getElementById('a');
	const divB = doc.getElementById('b');
	assert.deepEqual(
		divA.querySelectorAll('[data-idx="5"]').map((el) => el.id),
		['s1'],
	);
	assert.equal(divB.querySelector('[data-idx="5"]')?.id, 's3');
	assert.equal(divB.querySelector('[data-idx="6"]'), null);

	// Unrelated attribute writes must not evict cached data-idx entries.
	const p1 = doc.getElementById('p1');
	p1.setAttribute('data-other', '1');
	assert.equal(doc._attrQueryCache.has('data-idx\x005'), true);

	// setAttribute and removeAttribute on cached attr name invalidate cleanly.
	p1.setAttribute('data-idx', '5');
	assert.deepEqual(
		doc.querySelectorAll('[data-idx="5"]').map((el) => el.id),
		['s1', 's3', 'p1'],
	);
	const s1 = doc.getElementById('s1');
	s1.removeAttribute('data-idx');
	assert.deepEqual(
		doc.querySelectorAll('[data-idx="5"]').map((el) => el.id),
		['s3', 'p1'],
	);

	// Structural mutations clear attribute cache.
	const extra = doc.createElement('span');
	extra.setAttribute('id', 's4');
	extra.setAttribute('data-idx', '5');
	divA.appendChild(extra);
	assert.deepEqual(
		doc.querySelectorAll('[data-idx="5"]').map((el) => el.id),
		['s4', 's3', 'p1'],
	);

	// Case-insensitive and style attributes bypass the attribute cache.
	assert.deepEqual(
		doc.querySelectorAll('[data-case="abc" i]').map((el) => el.id),
		['s1'],
	);
	p1.style.color = 'red';
	assert.equal(doc.querySelectorAll('[style]').length, 1);
	assert.equal(doc.querySelector('[style]')?.id, 'p1');
	assert.equal(doc._attrQueryNames.has('style'), false);
});
