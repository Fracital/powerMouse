import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('escapeText and escapeAttr serialize U+00A0 as &nbsp; alongside existing escapes', async () => {
	const { VirtualDocument } = await loadVDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');

	// Plain ASCII remains untouched.
	el.textContent = 'hello world';
	el.setAttribute('title', 'plain ascii');
	assert.equal(el.outerHTML, '<div title="plain ascii">hello world</div>');

	// U+00A0 alone in text and attribute.
	el.textContent = 'a\u00a0b';
	el.setAttribute('title', 'x\u00a0y');
	assert.equal(el.outerHTML, '<div title="x&nbsp;y">a&nbsp;b</div>');

	// Mixed with &, <, >, " and leading/trailing NBSP.
	el.textContent = '\u00a0a & <b>\u00a0';
	el.setAttribute('data-v', '\u00a0"a&b"\u00a0');
	assert.equal(
		el.outerHTML,
		'<div title="x&nbsp;y" data-v="&nbsp;&quot;a&amp;b&quot;&nbsp;">&nbsp;a &amp; &lt;b&gt;&nbsp;</div>',
	);

	// Raw text elements like <script> / <style> keep literal text without entity escaping.
	const script = doc.createElement('script');
	script.textContent = 'const s = "a\u00a0b & c";';
	assert.equal(script.outerHTML, '<script>const s = "a\u00a0b & c";</script>');
});
