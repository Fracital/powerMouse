import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualCSSStyleSheet } from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('CSSStyleSheet.insertRule rejects empty, comment-only, and multi-rule strings', async () => {
	const { VirtualCSSStyleSheet } = await loadCssom();
	const sheet = new VirtualCSSStyleSheet();

	for (const bad of [
		'',
		'   ',
		'/* comment only */',
		'.a { color: red; } .b { color: blue; }',
		'no-braces',
	]) {
		assert.throws(
			() => sheet.insertRule(bad, 0),
			(err) => err?.name === 'SyntaxError',
			`expected SyntaxError for ${JSON.stringify(bad)}`,
		);
	}
	assert.equal(sheet.cssRules.length, 0);

	// Valid single rule inserts cleanly.
	const idx = sheet.insertRule('.a { color: red; }', 0);
	assert.equal(idx, 0);
	assert.equal(sheet.cssRules.length, 1);
	assert.equal(sheet.cssRules[0].selectorText, '.a');
});
