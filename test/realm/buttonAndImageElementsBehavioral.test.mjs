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

describe('src/vdom/mdnHtmlElements.ts button and image elements behavioral', () => {
	test('VirtualHTMLButtonElement validates type, formEnctype, formMethod, and reflects disabled/value', () => {
		const doc = new VirtualDocument();
		const btn = createHtmlElementForTag(doc, 'button');

		assert.equal(btn.type, 'submit');
		btn.type = 'RESET';
		assert.equal(btn.type, 'reset');
		btn.type = 'button';
		assert.equal(btn.type, 'button');
		btn.type = 'bogus';
		assert.equal(btn.type, 'submit');

		btn.name = 'go';
		btn.value = '1';
		btn.disabled = true;
		assert.equal(btn.name, 'go');
		assert.equal(btn.value, '1');
		assert.equal(btn.disabled, true);

		btn.formAction = 'https://example.test/submit';
		assert.equal(btn.formAction, 'https://example.test/submit');

		btn.formEnctype = 'multipart/form-data';
		assert.equal(btn.formEnctype, 'multipart/form-data');
		btn.formEnctype = 'invalid';
		assert.equal(btn.formEnctype, '');

		btn.formMethod = 'DIALOG';
		assert.equal(btn.formMethod, 'dialog');
		btn.formMethod = 'put';
		assert.equal(btn.formMethod, '');
	});

	test('VirtualHTMLImageElement reflects src/currentSrc/srcset/sizes/alt/crossOrigin and clamps width/height', () => {
		const doc = new VirtualDocument();
		const img = createHtmlElementForTag(doc, 'img');

		assert.equal(img.src, '');
		assert.equal(img.currentSrc, '');
		assert.equal(img.width, 0);
		assert.equal(img.height, 0);
		assert.equal(img.crossOrigin, null);

		img.src = 'https://example.test/pic.png';
		img.srcset = 'https://example.test/pic@2x.png 2x';
		img.sizes = '100vw';
		img.alt = 'Logo';
		img.crossOrigin = 'anonymous';
		assert.equal(img.currentSrc, 'https://example.test/pic.png');
		assert.equal(img.srcset, 'https://example.test/pic@2x.png 2x');
		assert.equal(img.sizes, '100vw');
		assert.equal(img.alt, 'Logo');
		assert.equal(img.crossOrigin, 'anonymous');

		img.width = 123.9;
		img.height = -20;
		assert.equal(img.width, 123);
		assert.equal(img.height, 0);

		img.width = NaN;
		assert.equal(img.width, 0);

		img.crossOrigin = null;
		assert.equal(img.crossOrigin, null);
	});
});
