import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				parseHTMLDocument,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, parseHTMLDocument } = mod;

describe('src/vdom/VirtualDOM.ts attribute name validation and open html merge behavioral', () => {
	test('setAttribute validates ASCII and Unicode XML attribute names', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');

		for (const valid of ['data-x_1.2:z', '_a', ':ns', '\u00e9', 'a\u00b7b']) {
			el.setAttribute(valid, '1');
			assert.equal(el.getAttribute(valid), '1');
		}

		for (const invalid of ['', '1a', '-a', 'a b', 'a=b', 'a<b', '\u00a9']) {
			assert.throws(
				() => el.setAttribute(invalid, '1'),
				(err) => err?.name === 'InvalidCharacterError',
			);
		}
	});

	test('findOpenHtmlElement merges duplicate html attrs and isolates template/shadow boundaries', () => {
		const doc = parseHTMLDocument(
			'<html lang="en"><head></head><body><html class="dup" data-extra="ok"><p>in</p></body></html>',
		);
		assert.equal(doc.documentElement.getAttribute('lang'), 'en');
		assert.equal(doc.documentElement.getAttribute('class'), 'dup');
		assert.equal(doc.documentElement.getAttribute('data-extra'), 'ok');
		assert.equal(doc.querySelectorAll('html').length, 1);

		const doc2 = parseHTMLDocument(
			'<html lang="fr"><body><template><html class="tpl"><span>t</span></html></template></body></html>',
		);
		assert.equal(doc2.documentElement.getAttribute('lang'), 'fr');
		assert.equal(doc2.documentElement.getAttribute('class'), null);
		const tpl = doc2.querySelector('template');
		assert.equal(tpl.content.firstChild?.localName, 'html');
		assert.equal(tpl.content.firstChild?.getAttribute('class'), 'tpl');
	});
});
