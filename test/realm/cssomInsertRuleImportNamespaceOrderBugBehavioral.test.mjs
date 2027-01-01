import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/mdnCssomObservers.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64');
	return import(url);
}

test('VirtualCSSStyleSheet.insertRule enforces @import and @namespace ordering with HierarchyRequestError', async () => {
	const { VirtualCSSStyleSheet } = await loadCssom();

	// @import after style rule throws HierarchyRequestError
	{
		const sheet = new VirtualCSSStyleSheet();
		sheet.insertRule('body { color: red; }', 0);
		assert.throws(
			() => sheet.insertRule('@import url("a.css");', 1),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.equal(sheet.cssRules.length, 1);
	}

	// @import before style rule succeeds; style rule before @import throws
	{
		const sheet = new VirtualCSSStyleSheet();
		sheet.insertRule('body { color: red; }', 0);
		assert.equal(sheet.insertRule('@import url("a.css");', 0), 0);
		assert.equal(sheet.insertRule('@import url("b.css");', 1), 1);
		assert.throws(
			() => sheet.insertRule('p { margin: 0; }', 0),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.equal(sheet.cssRules.length, 3);
	}

	// @namespace must follow @import and precede style rules
	{
		const sheet = new VirtualCSSStyleSheet();
		sheet.insertRule('@import url("a.css");', 0);
		assert.throws(
			() =>
				sheet.insertRule('@namespace url("http://www.w3.org/2000/svg");', 0),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.equal(
			sheet.insertRule('@namespace url("http://www.w3.org/2000/svg");', 1),
			1,
		);
		assert.equal(sheet.insertRule('div { display: block; }', 2), 2);
		assert.throws(
			() =>
				sheet.insertRule(
					'@namespace svg url("http://www.w3.org/2000/svg");',
					3,
				),
			(err) => err?.name === 'HierarchyRequestError',
		);
		assert.throws(
			() => sheet.insertRule('span { color: blue; }', 1),
			(err) => err?.name === 'HierarchyRequestError',
		);
	}
});
