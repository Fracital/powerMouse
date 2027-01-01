import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomObfuscate() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/domObfuscate.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

const KEY = 'w700-test-key-01';

test('tokens, ids, data-* attributes, and classList roundtrip cleanly', async () => {
	const {
		obfuscateToken,
		deobfuscateToken,
		obfuscateId,
		deobfuscateId,
		obfuscateAttrName,
		deobfuscateAttrName,
		isDataAttr,
		obfuscateClassList,
		deobfuscateClassList,
	} = await loadDomObfuscate();

	for (const tok of ['hero', 'nav-item', 'btn_primary', 'x']) {
		const obf = obfuscateToken(tok, KEY);
		assert.notEqual(obf, tok);
		assert.equal(deobfuscateToken(obf, KEY), tok);
		assert.equal(obfuscateToken(obf, KEY), obf);
	}
	assert.equal(deobfuscateToken('not-obfuscated', KEY), null);

	const idObf = obfuscateId('main-header', KEY);
	assert.notEqual(idObf, 'main-header');
	assert.equal(deobfuscateId(idObf, KEY), 'main-header');

	assert.equal(isDataAttr('data-test-id'), true);
	assert.equal(isDataAttr('id'), false);
	const attrObf = obfuscateAttrName('data-user-role', KEY);
	assert.notEqual(attrObf, 'data-user-role');
	assert.equal(deobfuscateAttrName(attrObf, KEY), 'data-user-role');
	assert.equal(obfuscateAttrName('href', KEY), 'href');

	const classes = 'card card--active is-open';
	const clsObf = obfuscateClassList(classes, KEY);
	assert.notEqual(clsObf, classes);
	assert.equal(deobfuscateClassList(clsObf, KEY), classes);
});

test('custom element tags, HTML tags, exportparts, CSS selectors, and stylesheets roundtrip cleanly', async () => {
	const {
		isCustomElementTag,
		obfuscateTagName,
		deobfuscateTagName,
		obfuscateHTMLTags,
		deobfuscateHTMLTags,
		obfuscateExportParts,
		deobfuscateExportParts,
		obfuscateSelector,
		deobfuscateSelector,
		obfuscateCSS,
		deobfuscateCSS,
	} = await loadDomObfuscate();

	assert.equal(isCustomElementTag('my-widget'), true);
	assert.equal(isCustomElementTag('div'), false);

	const tagObf = obfuscateTagName('my-widget', KEY);
	assert.notEqual(tagObf, 'my-widget');
	assert.equal(isCustomElementTag(tagObf), true);
	assert.equal(deobfuscateTagName(tagObf, KEY), 'my-widget');
	assert.equal(obfuscateTagName('div', KEY), 'div');

	const html = '<my-widget><span>ok</span></my-widget>';
	const htmlObf = obfuscateHTMLTags(html, KEY);
	assert.notEqual(htmlObf, html);
	assert.equal(deobfuscateHTMLTags(htmlObf, KEY), html);

	const ep = 'header: outer-header, footer';
	const epObf = obfuscateExportParts(ep, KEY);
	assert.notEqual(epObf, ep);
	assert.equal(deobfuscateExportParts(epObf, KEY), ep);

	const sel = 'my-widget.card#main-box[data-state="on"] > span';
	const selObf = obfuscateSelector(sel, KEY);
	assert.notEqual(selObf, sel);
	assert.equal(deobfuscateSelector(selObf, KEY), sel);

	const css =
		'my-widget.card#main-box[data-state="on"] { color: red; }\n.btn:hover { opacity: 0.8; }';
	const cssObf = obfuscateCSS(css, KEY);
	assert.notEqual(cssObf, css);
	assert.equal(deobfuscateCSS(cssObf, KEY), css);
});
