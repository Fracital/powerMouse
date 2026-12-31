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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLImageElement metadata and decode behavioral', () => {
	test('reflects complete, natural dims, loading, decoding, referrerPolicy, isMap, useMap, and decode', async () => {
		const doc = new VirtualDocument();
		const img = createHtmlElementForTag(doc, 'img');

		assert.equal(img.naturalWidth, 0);
		assert.equal(img.naturalHeight, 0);
		assert.equal(img.complete, true);

		img.src = 'https://example.test/hero.png';
		assert.equal(img.complete, false);
		img.removeAttribute('src');
		assert.equal(img.complete, true);
		img.srcset = 'https://example.test/hero@2x.png 2x';
		assert.equal(img.complete, false);

		assert.equal(img.loading, 'eager');
		img.loading = 'LAZY';
		assert.equal(img.loading, 'lazy');
		img.loading = 'invalid';
		assert.equal(img.loading, 'eager');

		assert.equal(img.decoding, 'auto');
		img.decoding = 'ASYNC';
		assert.equal(img.decoding, 'async');
		img.decoding = 'sync';
		assert.equal(img.decoding, 'sync');
		img.decoding = 'invalid';
		assert.equal(img.decoding, 'auto');

		assert.equal(img.referrerPolicy, '');
		img.referrerPolicy = 'no-referrer';
		assert.equal(img.referrerPolicy, 'no-referrer');

		assert.equal(img.isMap, false);
		img.isMap = true;
		assert.equal(img.hasAttribute('ismap'), true);
		img.isMap = false;
		assert.equal(img.hasAttribute('ismap'), false);

		assert.equal(img.useMap, '');
		img.useMap = '#nav';
		assert.equal(img.useMap, '#nav');

		assert.equal(await img.decode(), undefined);
	});
});
