import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument } = mod;

describe('src/vdom/VirtualDOM.ts VirtualElement.hasClass, attr flush, and ShadowRoot innerHTML behavioral', () => {
	test('hasClass matches exact ASCII-space-delimited tokens and rejects substrings', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		assert.equal(el.hasClass('btn'), false);
		assert.equal(el.hasClass(''), false);

		el.setAttribute('class', 'btn-primary\tbtn\nactive');
		assert.equal(el.hasClass('btn'), true);
		assert.equal(el.hasClass('btn-primary'), true);
		assert.equal(el.hasClass('active'), true);
		assert.equal(el.hasClass('act'), false);
		assert.equal(el.hasClass('primary'), false);
		assert.equal(el.hasClass('btn-primary\tbtn\nactive-extra'), false);
	});

	test('hasAttribute/getAttribute/attributes handle dirty inline style and ShadowRoot parses innerHTML/setHTMLUnsafe', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		assert.equal(el.hasAttribute('style'), false);
		assert.equal(el.getAttribute('STYLE'), null);
		assert.equal(el.attributes.size, 0);

		el.style.setProperty('display', 'block');
		assert.equal(el.hasAttribute('STYLE'), true);
		assert.equal(el.style._hasDirtyAttribute(), true);
		assert.equal(el.getAttribute('STYLE'), 'display: block;');
		assert.equal(el.style._hasDirtyAttribute(), false);
		assert.equal(el.attributes.get('style'), 'display: block;');

		const sr = el.attachShadow({ mode: 'open' });
		sr.innerHTML = '<p id="s1">hello</p>';
		assert.equal(sr.innerHTML, '<p id="s1">hello</p>');
		assert.equal(sr.getElementById('s1')?.textContent, 'hello');

		sr.setHTMLUnsafe('<span>replaced</span>');
		assert.equal(sr.innerHTML, '<span>replaced</span>');
		assert.deepEqual(sr.elementsFromPoint(Number.NaN, 0), []);
		assert.equal(sr.elementFromPoint(0, Number.POSITIVE_INFINITY), null);
	});
});
