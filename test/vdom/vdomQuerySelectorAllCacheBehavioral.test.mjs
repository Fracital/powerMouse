import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { VirtualDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('querySelectorAll single-tag and single-class reuse doc caches and return static snapshots', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const head = doc.createElement('head');
	const headDiv = doc.createElement('div');
	headDiv.setAttribute('class', 'r-3 in-head');
	head.appendChild(headDiv);
	const body = doc.createElement('body');
	body.setAttribute('class', 'r-3');
	html.appendChild(head);
	html.appendChild(body);
	doc.appendChild(html);

	for (let i = 0; i < 30; i++) {
		const div = doc.createElement('div');
		div.setAttribute('class', `r-${i % 10}`);
		body.appendChild(div);
	}

	// Document-level tag and class queries populate caches and return static slices.
	const docDivs1 = doc.querySelectorAll('div');
	assert.equal(docDivs1.length, 31);
	assert.ok(doc._tagQueryCache.has('div'));
	const docR31 = doc.querySelectorAll('.r-3');
	assert.equal(docR31.length, 5);
	assert.ok(doc._classQueryCache.has('r-3'));

	// Uppercase tag selector hits the same lowercased tag cache entry.
	const docDivsUpper = doc.querySelectorAll('DIV');
	assert.equal(docDivsUpper.length, 31);

	// Mutating the returned array must not corrupt the cached list.
	docDivs1.pop();
	docR31.push(html);
	assert.equal(doc.querySelectorAll('div').length, 31);
	assert.equal(doc.querySelectorAll('.r-3').length, 5);

	// Body-level queries exclude head elements and body itself.
	const bodyDivs = body.querySelectorAll('div');
	assert.equal(bodyDivs.length, 30);
	assert.ok(!bodyDivs.includes(headDiv));
	const bodyR3 = body.querySelectorAll('.r-3');
	assert.equal(bodyR3.length, 3);
	assert.ok(!bodyR3.includes(body));
	assert.ok(!bodyR3.includes(headDiv));

	// DocumentElement queries exclude html itself and include both head and body.
	assert.equal(html.querySelectorAll('div').length, 31);
	assert.equal(html.querySelectorAll('html').length, 0);

	// Miss queries populate the cache with empty arrays and short-circuit on subtrees.
	assert.equal(doc.querySelectorAll('.missing').length, 0);
	assert.equal(body.querySelectorAll('.missing').length, 0);
	assert.equal(body.querySelectorAll('span').length, 0);
	assert.ok(doc._tagQueryCache.has('span'));
	assert.ok(doc._classQueryCache.has('missing'));

	// Snapshot stays static after DOM mutations and caches invalidate properly.
	const extra = doc.createElement('div');
	extra.setAttribute('class', 'r-3 missing');
	body.appendChild(extra);
	assert.equal(docDivsUpper.length, 31);
	assert.equal(bodyDivs.length, 30);
	assert.equal(bodyR3.length, 3);
	assert.equal(doc.querySelectorAll('div').length, 32);
	assert.equal(body.querySelectorAll('div').length, 31);
	assert.equal(body.querySelectorAll('.r-3').length, 4);
	assert.equal(body.querySelectorAll('.missing').length, 1);
});

test('querySelectorAll ignores doc cache for detached subtrees', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument('https://example.test/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);

	// Warm empty document caches.
	assert.equal(doc.querySelectorAll('div').length, 0);
	assert.equal(doc.querySelectorAll('.r-3').length, 0);

	const detached = doc.createElement('div');
	detached.setAttribute('class', 'r-3');
	const child = doc.createElement('div');
	child.setAttribute('class', 'r-3');
	detached.appendChild(child);

	assert.equal(detached.querySelectorAll('div').length, 1);
	assert.equal(detached.querySelectorAll('.r-3').length, 1);
});
