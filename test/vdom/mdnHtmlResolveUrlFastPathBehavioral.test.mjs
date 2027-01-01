import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('resolveDocumentUrl and parseUrlOrNull fast path preserves URL resolution parity', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument();
	doc.url = 'https://example.com/dir/page.html';
	let nextId = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, nextId++);

	const aRel = el('a');
	aRel.setAttribute('href', '../api/v2/items?sort=asc#top');
	assert.equal(aRel.href, 'https://example.com/api/v2/items?sort=asc#top');
	assert.equal(aRel.origin, 'https://example.com');
	assert.equal(aRel.pathname, '/api/v2/items');
	assert.equal(aRel.search, '?sort=asc');
	assert.equal(aRel.hash, '#top');

	const imgRoot = el('img');
	imgRoot.setAttribute('src', '/assets/hero.webp');
	assert.equal(imgRoot.src, 'https://example.com/assets/hero.webp');

	const scriptAbs = el('script');
	scriptAbs.setAttribute('src', 'https://cdn.example.com/app.js');
	assert.equal(scriptAbs.src, 'https://cdn.example.com/app.js');

	const aEmpty = el('a');
	aEmpty.setAttribute('href', '');
	assert.equal(aEmpty.href, 'https://example.com/dir/page.html');
	assert.equal(aEmpty.pathname, '/dir/page.html');

	const aMailto = el('a');
	aMailto.setAttribute('href', 'mailto:test@example.com');
	assert.equal(aMailto.href, 'mailto:test@example.com');
	assert.equal(aMailto.origin, 'null');

	// Verify missing base returns raw string without throwing.
	const blankDoc = new VirtualDocument();
	blankDoc.url = 'about:blank';
	const aBlank = createHtmlElementForTag(blankDoc, 'a', nextId++);
	aBlank.setAttribute('href', '../rel');
	assert.equal(aBlank.href, '../rel');
	assert.equal(aBlank.pathname, '');
});
