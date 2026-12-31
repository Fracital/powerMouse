import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts template and meta behavioral', () => {
	test('VirtualHTMLTemplateElement parses innerHTML into content fragment, reflects shadowroot attrs, and deep-clones', () => {
		const doc = new VirtualDocument();
		const tpl = createHtmlElementForTag(doc, 'template');

		tpl.innerHTML = '<span class="item">hi</span>';
		assert.equal(tpl.childNodes.length, 0);
		assert.equal(tpl.content.childNodes.length, 1);
		assert.equal(tpl.innerHTML, '<span class="item">hi</span>');

		tpl.shadowRootMode = 'OPEN';
		assert.equal(tpl.shadowRootMode, 'open');
		tpl.shadowRootMode = 'invalid';
		assert.equal(tpl.shadowRootMode, '');
		tpl.shadowRootMode = 'closed';
		assert.equal(tpl.shadowRootMode, 'closed');

		tpl.shadowRootDelegatesFocus = true;
		tpl.shadowRootClonable = true;
		tpl.shadowRootSerializable = true;
		assert.equal(tpl.shadowRootDelegatesFocus, true);
		assert.equal(tpl.shadowRootClonable, true);
		assert.equal(tpl.shadowRootSerializable, true);

		const shallow = tpl.cloneNode(false);
		assert.equal(shallow.content.childNodes.length, 0);
		assert.equal(shallow.shadowRootMode, 'closed');

		const deep = tpl.cloneNode(true);
		assert.equal(deep.content.childNodes.length, 1);
		assert.equal(deep.innerHTML, '<span class="item">hi</span>');

		tpl.shadowRootDelegatesFocus = false;
		assert.equal(tpl.shadowRootDelegatesFocus, false);
	});

	test('VirtualHTMLMetaElement reflects name, httpEquiv, media, scheme, and content', () => {
		const doc = new VirtualDocument();
		const meta = createHtmlElementForTag(doc, 'meta');

		assert.equal(meta.name, '');
		assert.equal(meta.httpEquiv, '');
		assert.equal(meta.media, '');
		assert.equal(meta.scheme, '');
		assert.equal(meta.content, '');

		meta.name = 'viewport';
		meta.httpEquiv = 'refresh';
		meta.media = '(min-width: 600px)';
		meta.scheme = 'https';
		meta.content = 'width=device-width';

		assert.equal(meta.getAttribute('name'), 'viewport');
		assert.equal(meta.getAttribute('http-equiv'), 'refresh');
		assert.equal(meta.getAttribute('media'), '(min-width: 600px)');
		assert.equal(meta.getAttribute('scheme'), 'https');
		assert.equal(meta.getAttribute('content'), 'width=device-width');
		assert.equal(meta.content, 'width=device-width');
	});
});
