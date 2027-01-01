import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('domObfuscate roundtrips ids, class lists, tags, attributes, HTML, CSS, and selectors', async () => {
	const {
		obfuscateId,
		deobfuscateId,
		obfuscateClassList,
		deobfuscateClassList,
		obfuscateTagName,
		deobfuscateTagName,
		obfuscateAttrName,
		deobfuscateAttrName,
		obfuscateHTMLTags,
		deobfuscateHTMLTags,
		obfuscateCSS,
		deobfuscateCSS,
		obfuscateSelector,
		deobfuscateSelector,
	} = await loadModule('src/domObfuscate.ts');

	const key = '0123456789abcdef0123456789abcdef';
	const wrongKey = 'fedcba9876543210fedcba9876543210';

	// IDs including Unicode and emoji surrogate pairs.
	for (const id of ['main-nav', 'café-header', 'badge-🚀-1']) {
		const obf = obfuscateId(id, key);
		assert.notEqual(obf, id);
		assert.equal(deobfuscateId(obf, key), id);
		assert.notEqual(deobfuscateId(obf, wrongKey), id);
	}

	// Class lists preserve whitespace-separated tokens and reject wrong keys.
	const cls = 'hero card-🚀 café';
	const obfCls = obfuscateClassList(cls, key);
	assert.notEqual(obfCls, cls);
	assert.equal(deobfuscateClassList(obfCls, key), cls);
	assert.notEqual(deobfuscateClassList(obfCls, wrongKey), cls);

	// Standard HTML tags stay untouched; custom elements roundtrip.
	assert.equal(obfuscateTagName('div', key), 'div');
	const obfTag = obfuscateTagName('my-widget', key);
	assert.notEqual(obfTag, 'my-widget');
	assert.equal(deobfuscateTagName(obfTag, key), 'my-widget');

	// Non-data attributes stay untouched; data-* attributes roundtrip.
	assert.equal(obfuscateAttrName('href', key), 'href');
	const obfAttr = obfuscateAttrName('data-track-id', key);
	assert.notEqual(obfAttr, 'data-track-id');
	assert.equal(deobfuscateAttrName(obfAttr, key), 'data-track-id');

	// HTML custom element tags and data-* attributes roundtrip.
	const html =
		'<my-widget id="hero-1" class="card active" data-item-id="42"><span>hi</span></my-widget>';
	const obfHtml = obfuscateHTMLTags(html, key);
	assert.ok(obfHtml.includes('<span'));
	assert.notEqual(obfHtml, html);
	assert.equal(deobfuscateHTMLTags(obfHtml, key), html);

	// CSS rules and selectors roundtrip cleanly.
	const sel = '#main-nav .card[data-track-id="abc"] > my-widget';
	const obfSel = obfuscateSelector(sel, key);
	assert.notEqual(obfSel, sel);
	assert.equal(deobfuscateSelector(obfSel, key), sel);

	const css = `${sel} { color: red; }`;
	const obfCss = obfuscateCSS(css, key);
	assert.notEqual(obfCss, css);
	assert.equal(deobfuscateCSS(obfCss, key), css);
});
