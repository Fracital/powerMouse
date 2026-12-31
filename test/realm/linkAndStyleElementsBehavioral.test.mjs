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

describe('src/vdom/mdnHtmlElements.ts link and style elements behavioral', () => {
	test('VirtualHTMLLinkElement reflects attrs, normalizes crossOrigin, and gates sheet on rel+href', () => {
		const doc = new VirtualDocument();
		const link = createHtmlElementForTag(doc, 'link');

		assert.equal(link.href, '');
		assert.equal(link.crossOrigin, null);
		assert.equal(link.sheet, null);

		link.rel = 'preload stylesheet';
		assert.equal(link.sheet, null);
		assert.equal(link.relList.contains('stylesheet'), true);

		link.href = 'https://example.test/app.css';
		link.as = 'style';
		link.media = 'screen';
		link.type = 'text/css';
		link.integrity = 'sha384-abc';
		link.referrerPolicy = 'no-referrer';
		link.crossOrigin = 'use-credentials';

		assert.equal(link.as, 'style');
		assert.equal(link.media, 'screen');
		assert.equal(link.type, 'text/css');
		assert.equal(link.integrity, 'sha384-abc');
		assert.equal(link.referrerPolicy, 'no-referrer');
		assert.equal(link.crossOrigin, 'use-credentials');

		const sheet = link.sheet;
		assert.ok(sheet);
		assert.equal(link.sheet, sheet);
		assert.equal(sheet.disabled, false);

		link.disabled = true;
		assert.equal(link.disabled, true);
		assert.equal(sheet.disabled, true);

		link.crossOrigin = null;
		assert.equal(link.crossOrigin, null);

		link.rel = 'icon';
		assert.equal(link.sheet, null);
	});

	test('VirtualHTMLStyleElement reflects media, lazily creates sheet, and syncs disabled', () => {
		const doc = new VirtualDocument();
		const style = createHtmlElementForTag(doc, 'style');

		assert.equal(style.media, '');
		assert.equal(style.disabled, false);

		style.media = 'print';
		assert.equal(style.getAttribute('media'), 'print');
		assert.equal(style.media, 'print');

		const sheet = style.sheet;
		assert.ok(sheet);
		assert.equal(style.sheet, sheet);
		assert.equal(sheet.disabled, false);

		style.disabled = true;
		assert.equal(style.disabled, true);
		assert.equal(sheet.disabled, true);
	});
});
