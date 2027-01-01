import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCSSStyleSheet,
					VirtualCSSMediaRule,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualCSSStyleSheet supports insertRule, deleteRule, ordering, bounds errors, and media nesting', async () => {
	const { VirtualCSSStyleSheet, VirtualCSSMediaRule } = await loadCssom();
	const sheet = new VirtualCSSStyleSheet();

	assert.equal(sheet.cssRules.length, 0);

	// Default index is 0 so later inserts prepend.
	sheet.insertRule('.b { color: blue; }');
	sheet.insertRule('.a { color: red; }');
	assert.equal(sheet.cssRules.length, 2);
	assert.equal(sheet.cssRules[0].selectorText, '.a');
	assert.equal(sheet.cssRules[1].selectorText, '.b');

	// Insert nested @media rule at end.
	const mediaIdx = sheet.insertRule(
		'@media (min-width: 600px) { .c { display: block; } }',
		2,
	);
	assert.equal(mediaIdx, 2);
	const media = sheet.cssRules[2];
	assert.ok(media instanceof VirtualCSSMediaRule);
	assert.equal(media.cssRules.length, 1);
	assert.equal(media.cssRules[0].selectorText, '.c');

	// Out-of-bounds insertRule / deleteRule throw IndexSizeError.
	assert.throws(
		() => sheet.insertRule('.bad { color: black; }', 99),
		(err) => err.name === 'IndexSizeError',
	);
	assert.throws(
		() => sheet.deleteRule(99),
		(err) => err.name === 'IndexSizeError',
	);

	// deleteRule updates ordering.
	sheet.deleteRule(0);
	assert.equal(sheet.cssRules.length, 2);
	assert.equal(sheet.cssRules[0].selectorText, '.b');
});

test('VirtualCSSStyleSheet replaceSync and async replace overwrite existing rules', async () => {
	const { VirtualCSSStyleSheet } = await loadCssom();
	const sheet = new VirtualCSSStyleSheet();

	sheet.replaceSync('.one { margin: 0; } .two { padding: 4px; }');
	assert.equal(sheet.cssRules.length, 2);
	assert.equal(sheet.cssRules[0].selectorText, '.one');
	assert.equal(sheet.cssRules[1].selectorText, '.two');

	await sheet.replace('.only { opacity: 0.5; }');
	assert.equal(sheet.cssRules.length, 1);
	assert.equal(sheet.cssRules[0].selectorText, '.only');
});
