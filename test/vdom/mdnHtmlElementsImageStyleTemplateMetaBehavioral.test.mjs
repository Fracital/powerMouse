import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLImageElement handles src, crossOrigin normalization, alt, and width/height', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const img = createHtmlElementForTag(doc, 'img', 900);

	assert.equal(img.src, '');
	assert.equal(img.currentSrc, '');
	assert.equal(img.crossOrigin, null);
	assert.equal(img.width, 0);

	img.src = 'https://img.example/pic.png';
	img.alt = 'sample';
	img.width = 320;
	img.height = 240;
	img.crossOrigin = 'USE-CREDENTIALS';
	assert.equal(img.currentSrc, 'https://img.example/pic.png');
	assert.equal(img.alt, 'sample');
	assert.equal(img.width, 320);
	assert.equal(img.height, 240);
	assert.equal(img.crossOrigin, 'use-credentials');

	img.crossOrigin = 'bogus';
	assert.equal(img.crossOrigin, 'anonymous');
	img.crossOrigin = null;
	assert.equal(img.crossOrigin, null);
});

test('VirtualHTMLStyleElement, VirtualHTMLTemplateElement, and VirtualHTMLMetaElement expose core fields', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();

	const style = createHtmlElementForTag(doc, 'style', 910);
	style.media = 'screen';
	assert.equal(style.media, 'screen');
	assert.equal(style.disabled, false);
	style.disabled = true;
	assert.equal(style.disabled, true);

	const tpl = createHtmlElementForTag(doc, 'template', 911);
	assert.ok(tpl.content);
	assert.equal(tpl.content.nodeType, 11);

	const meta = createHtmlElementForTag(doc, 'meta', 912);
	meta.name = 'viewport';
	meta.content = 'width=device-width';
	meta.httpEquiv = 'content-type';
	meta.media = 'all';
	meta.scheme = 'https';
	assert.equal(meta.name, 'viewport');
	assert.equal(meta.content, 'width=device-width');
	assert.equal(meta.httpEquiv, 'content-type');
	assert.equal(meta.media, 'all');
	assert.equal(meta.scheme, 'https');
});
