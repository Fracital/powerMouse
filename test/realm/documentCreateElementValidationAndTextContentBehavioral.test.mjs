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

describe('src/vdom/VirtualDOM.ts document createElement validation and textContent behavioral', () => {
	test('createElement rejects invalid tag names with InvalidCharacterError and accepts valid names', () => {
		const doc = new VirtualDocument();
		for (const valid of ['div', 'my-card', '_x', 'a.b', '\u00e9']) {
			const el = doc.createElement(valid);
			assert.equal(el.localName, valid.toLowerCase());
		}

		for (const invalid of ['', '1div', '-x', ':ns', 'a b', '<div>', '\u00a9']) {
			assert.throws(
				() => doc.createElement(invalid),
				(err) => err?.name === 'InvalidCharacterError',
			);
		}
	});

	test('document.textContent is always null/empty no-op and document.title without head is a no-op', () => {
		const doc = new VirtualDocument();
		assert.equal(doc.textContent, '');
		doc.textContent = 'ignored';
		assert.equal(doc.textContent, '');
		assert.equal(doc.childNodes.length, 0);

		const html = doc.createElement('html');
		doc.appendChild(html);
		doc.title = 'No Head';
		assert.equal(doc.title, '');

		const head = doc.createElement('head');
		html.appendChild(head);
		doc.title = '  Hello World  ';
		assert.equal(doc.title, 'Hello World');
		assert.equal(doc.querySelector('title')?.textContent, '  Hello World  ');
	});
});
