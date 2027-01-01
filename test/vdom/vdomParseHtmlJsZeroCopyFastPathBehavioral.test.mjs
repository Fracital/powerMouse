import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseHTMLDocument } = await loadModule('src/vdom/VirtualDOM.ts');
const vdomCore = await loadModule('src/vdom/vdomCoreWasm.ts');
const vdomSource = fs.readFileSync('src/vdom/VirtualDOM.ts', 'utf8');

describe('src/vdom/VirtualDOM parseHTMLInto zero-copy JS fast path', () => {
	test('bypasses WASM token-copy path while keeping vdomCoreWasm exports intact', () => {
		assert.equal(vdomSource.includes('tokenizeHtmlWasm('), false);
		assert.equal(vdomSource.includes('parseHTMLTokensInto'), false);
		assert.equal(typeof vdomCore.initVdomCoreWasm, 'function');
		assert.equal(typeof vdomCore.tokenizeHtmlWasm, 'function');
		assert.equal(typeof vdomCore.forEachVdomHtmlToken, 'function');
	});

	test('parses >= 64 KiB HTML documents accurately with entities, scripts, SVG, and DSD', () => {
		const card = (i) =>
			`<article class="card" data-id="${i}"><h2>Item &amp; ${i}</h2><p>Body <a href="/p/${i}">go</a></p></article>`;
		const cards = Array.from({ length: 800 }, (_, i) => card(i)).join('');
		const html =
			'<!doctype html><html lang="en"><head><title>Large</title>' +
			'<style>.a{content:"<b>"} </style>' +
			'<script>var x = 1 < 2 && 3 > 2;</script></head>' +
			'<html data-merged="1"><body>' +
			'<!-- kept comment -->' +
			'<svg viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg>' +
			`<main>${cards}</main>` +
			'<div id="host"><template shadowrootmode="open"><slot></slot></template><span>slotted</span></div>' +
			'</body></html>';
		assert.ok(html.length > 65536);

		const doc = parseHTMLDocument(html, 'https://example.com/');
		assert.equal(doc.documentElement.getAttribute('lang'), 'en');
		assert.equal(doc.documentElement.getAttribute('data-merged'), '1');
		assert.equal(doc.querySelectorAll('article.card').length, 800);
		assert.equal(doc.querySelector('h2').textContent, 'Item & 0');
		assert.equal(
			doc.querySelector('script').textContent,
			'var x = 1 < 2 && 3 > 2;',
		);
		assert.equal(
			doc.querySelector('svg').namespaceURI,
			'http://www.w3.org/2000/svg',
		);
		assert.equal(doc.getElementById('host').shadowRoot.mode, 'open');
	});
});
