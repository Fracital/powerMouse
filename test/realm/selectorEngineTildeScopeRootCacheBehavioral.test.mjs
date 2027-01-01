import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { parseHTMLDocument } from './src/vdom/VirtualDOM.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('SelectorEngine: A ~ B caches when scopeRoot is set and left compound lacks :scope', async () => {
	const { parseHTMLDocument } = await loadVdom();
	let items = '';
	for (let i = 0; i < 200; i++) {
		items += `<article class="card${i === 0 ? ' first' : i === 199 ? ' last' : ''}" id="c-${i}"></article>`;
	}
	const doc = parseHTMLDocument(
		`<!doctype html><html><body><main>${items}</main></body></html>`,
		'https://app.example/',
	);
	const main = doc.querySelector('main');

	// scoped querySelectorAll on element passes scopeRoot=main
	assert.equal(
		main.querySelectorAll('article.first ~ article.card').length,
		199,
	);
	assert.equal(main.querySelectorAll('#c-100 ~ article.card').length, 99);
	assert.equal(
		main.querySelectorAll(':scope > article.first ~ article.card').length,
		199,
	);
	assert.equal(
		main.querySelectorAll('article:has(~ article.last)').length,
		199,
	);
});
