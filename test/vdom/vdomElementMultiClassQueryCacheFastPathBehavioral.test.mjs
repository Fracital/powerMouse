import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('element.getElementsByClassName with multiple classes reuses narrowest cached class list with exact parity', async () => {
	const { parseHTMLDocument } = await loadVdom();
	let cards = '';
	for (let i = 0; i < 60; i++) {
		const cls = i % 10 === 0 ? 'card featured' : 'card';
		cards += `<article id="c${i}" class="${cls}"><button class="${i % 5 === 0 ? 'btn primary' : 'btn'}">Go</button></article>`;
	}
	const doc = parseHTMLDocument(
		`<!doctype html><html><body><aside class="card featured" id="aside"></aside><main id="m" class="card featured">${cards}</main></body></html>`,
		'https://example.com/',
	);
	const main = doc.getElementById('m');
	assert.ok(main);

	// Warm document class caches for both wide and narrow classes.
	assert.equal(doc.getElementsByClassName('card').length, 62);
	assert.equal(doc.getElementsByClassName('featured').length, 8);
	assert.equal(doc.getElementsByClassName('nonexistent').length, 0);

	// Document multi-class query also reuses narrowest cached single-class list.
	assert.deepEqual(
		Array.from(doc.getElementsByClassName('card featured')).map((el) => el.id),
		['aside', 'm', 'c0', 'c10', 'c20', 'c30', 'c40', 'c50'],
	);
	assert.equal(doc.getElementsByClassName('card nonexistent').length, 0);

	// Element multi-class query must exclude root itself and nodes outside root, preserving document order.
	const featured = Array.from(main.getElementsByClassName('card featured')).map(
		(el) => el.id,
	);
	assert.deepEqual(featured, ['c0', 'c10', 'c20', 'c30', 'c40', 'c50']);

	// Empty cached class short-circuits immediately.
	assert.equal(main.getElementsByClassName('card nonexistent').length, 0);

	// Duplicate class tokens remain accurate and deduplicated.
	assert.deepEqual(
		Array.from(main.getElementsByClassName('featured card featured')).map(
			(el) => el.id,
		),
		['c0', 'c10', 'c20', 'c30', 'c40', 'c50'],
	);

	// Mutations invalidate cached lists cleanly.
	const target = doc.getElementById('c1');
	target.classList.add('featured');
	assert.deepEqual(
		Array.from(main.getElementsByClassName('card featured')).map((el) => el.id),
		['c0', 'c1', 'c10', 'c20', 'c30', 'c40', 'c50'],
	);
});
