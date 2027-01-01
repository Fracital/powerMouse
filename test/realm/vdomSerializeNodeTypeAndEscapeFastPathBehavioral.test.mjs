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

test('serializeNodeTo, escapeText, and escapeAttr preserve exact HTML serialization', async () => {
	const { parseHTMLDocument } = await loadVdom();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body>' +
			'<div id="a" data-x="1&amp;2&quot;3&lt;4&gt;5" data-plain="hello world">plain &amp; &lt;tag&gt; "ok"</div>' +
			'<!-- safe comment --><!-- bad --!> comment -->' +
			'<script>var s = "a&b<c";</script>' +
			'<style>.a > .b { content: "x&y"; }</style>' +
			'<template><span>tpl</span></template>' +
			'<br>' +
			'</body></html>',
		'https://app.example/',
	);

	const div = doc.querySelector('#a');
	assert.equal(
		div.outerHTML,
		'<div id="a" data-x="1&amp;2&quot;3&lt;4&gt;5" data-plain="hello world">plain &amp; &lt;tag&gt; "ok"</div>',
	);

	const script = doc.querySelector('script');
	assert.equal(script.outerHTML, '<script>var s = "a&b<c";</script>');

	const style = doc.querySelector('style');
	assert.equal(style.outerHTML, '<style>.a > .b { content: "x&y"; }</style>');

	const tpl = doc.querySelector('template');
	assert.equal(tpl.outerHTML, '<template><span>tpl</span></template>');

	const br = doc.querySelector('br');
	assert.equal(br.outerHTML, '<br>');

	// comment close escaping
	const c = doc.createComment('x-->y');
	const wrap = doc.createElement('div');
	wrap.appendChild(c);
	assert.equal(wrap.innerHTML, '<!--x--&gt;y-->');
});
