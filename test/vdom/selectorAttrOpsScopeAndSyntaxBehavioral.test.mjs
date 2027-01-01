import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { VirtualDocument } = await loadVdom();

function makeDoc() {
	const doc = new VirtualDocument();
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, html, body };
}

function ids(root, selector) {
	return Array.from(root.querySelectorAll(selector)).map((el) => el.id);
}

describe('SelectorEngine attribute operators, :scope combinators, and syntax errors', () => {
	test('attribute operators ^=, $=, *=, ~=, |=, and case-insensitive i match expected elements', () => {
		const { body } = makeDoc();
		body.innerHTML =
			'<a id="a1" href="https://example.com/app.js" data-tags="alpha beta" lang="en-US"></a>' +
			'<a id="a2" href="http://other.org/style.CSS" data-tags="beta gamma" lang="en"></a>' +
			'<a id="a3" href="https://example.com/index.html" data-tags="alphabet" lang="fr-CA"></a>' +
			'<a id="a4" href="https://sub.example.com/file.Js" data-tags="delta" lang="enGB"></a>';

		assert.deepEqual(ids(body, '[href^="https://"]'), ['a1', 'a3', 'a4']);
		assert.deepEqual(ids(body, '[href$=".js"]'), ['a1']);
		assert.deepEqual(ids(body, '[href$=".js" i]'), ['a1', 'a4']);
		assert.deepEqual(ids(body, '[href*=".CSS"]'), ['a2']);
		assert.deepEqual(ids(body, '[href*=".css" i]'), ['a2']);
		assert.deepEqual(ids(body, '[data-tags~="alpha"]'), ['a1']);
		assert.deepEqual(ids(body, '[data-tags~="beta"]'), ['a1', 'a2']);
		assert.deepEqual(ids(body, '[lang|="en"]'), ['a1', 'a2']);
		assert.deepEqual(ids(body, '[lang|="EN" i]'), ['a1', 'a2']);
	});

	test(':scope >, adjacent sibling +, and general sibling ~ combinators match correctly', () => {
		const { body } = makeDoc();
		body.innerHTML =
			'<section id="box">' +
			'<div id="d1"><span id="nested"></span></div>' +
			'<p id="p1"></p>' +
			'<span id="s1"></span>' +
			'<p id="p2"></p>' +
			'<em id="e1"></em>' +
			'</section>';

		const box = body.querySelector('#box');
		assert.deepEqual(ids(box, ':scope > *'), ['d1', 'p1', 's1', 'p2', 'e1']);
		assert.deepEqual(ids(box, ':scope > span'), ['s1']);
		assert.deepEqual(ids(box, 'div + p'), ['p1']);
		assert.deepEqual(ids(box, 'p ~ *'), ['s1', 'p2', 'e1']);
		assert.deepEqual(ids(box, 'div ~ p'), ['p1', 'p2']);
	});

	test('empty and malformed selectors throw SyntaxError', () => {
		const { body } = makeDoc();
		const isSyntaxErr = (err) =>
			err?.name === 'SyntaxError' ||
			String(err?.message).includes('SyntaxError');

		for (const bad of ['', '   ', '[unclosed', 'div >', '> div', 'div..foo']) {
			assert.throws(() => body.querySelector(bad), isSyntaxErr, bad);
		}
	});
});
