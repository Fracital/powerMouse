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

test('SelectorEngine: general sibling (~) and :has(~) match accurately on large sibling lists', async () => {
	const { parseHTMLDocument } = await loadVdom();
	let items = '';
	for (let i = 0; i < 200; i++) {
		const cls =
			i === 10
				? 'card first'
				: i === 189
					? 'card last'
					: i === 100
						? 'card mid'
						: 'card';
		items += `<article class="${cls}" id="c-${i}"></article>`;
	}
	const doc = parseHTMLDocument(
		`<!doctype html><html><body><main>${items}</main></body></html>`,
		'https://app.example/',
	);

	// Preceding sibling combinator (~)
	assert.equal(
		doc.querySelectorAll('article.first ~ article.card').length,
		189,
	);
	assert.equal(doc.querySelectorAll('#c-100 ~ article.card').length, 99);
	assert.equal(doc.querySelectorAll('article.last ~ article.card').length, 10);
	assert.equal(doc.querySelectorAll('.missing ~ article.card').length, 0);

	// Following sibling via :has(~)
	assert.equal(doc.querySelectorAll('article:has(~ article.last)').length, 189);
	assert.equal(doc.querySelectorAll('article:has(~ #c-100)').length, 100);
	assert.equal(doc.querySelectorAll('article:has(~ article.first)').length, 10);
	assert.equal(doc.querySelectorAll('article:has(~ .missing)').length, 0);
});
