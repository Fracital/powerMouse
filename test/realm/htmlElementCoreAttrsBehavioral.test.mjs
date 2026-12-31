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

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLElement core attrs behavioral', () => {
	test('reflects title, lang, dir, hidden, accessKey, tabIndex, and draggable defaults', () => {
		const doc = new VirtualDocument();
		const div = createHtmlElementForTag(doc, 'div');
		const link = createHtmlElementForTag(doc, 'a');
		const img = createHtmlElementForTag(doc, 'img');
		const btn = createHtmlElementForTag(doc, 'button');

		assert.equal(div.title, '');
		div.title = 'Tip';
		assert.equal(div.title, 'Tip');

		assert.equal(div.lang, '');
		div.lang = 'en-US';
		assert.equal(div.lang, 'en-US');

		assert.equal(div.dir, '');
		div.dir = 'RTL';
		assert.equal(div.dir, 'rtl');
		div.dir = 'invalid';
		assert.equal(div.dir, '');

		assert.equal(div.hidden, false);
		div.hidden = true;
		assert.equal(div.hasAttribute('hidden'), true);
		div.hidden = false;
		assert.equal(div.hasAttribute('hidden'), false);

		assert.equal(div.accessKey, '');
		div.accessKey = 'k';
		assert.equal(div.accessKey, 'k');

		assert.equal(div.tabIndex, -1);
		assert.equal(btn.tabIndex, 0);
		assert.equal(link.tabIndex, -1);
		assert.equal(link.draggable, false);
		assert.equal(img.draggable, true);

		link.setAttribute('href', 'https://example.test/');
		assert.equal(link.tabIndex, 0);
		assert.equal(link.draggable, true);

		div.tabIndex = 3.9;
		assert.equal(div.tabIndex, 3);
		div.tabIndex = Number.NaN;
		assert.equal(div.tabIndex, 0);

		img.draggable = false;
		assert.equal(img.draggable, false);
		assert.equal(img.getAttribute('draggable'), 'false');
	});
});
