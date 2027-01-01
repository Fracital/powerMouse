import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualCSSStyleSheet,
					VirtualCSSMediaRule,
					VirtualCSSSupportsRule,
					VirtualCSSLayerBlockRule,
				} from './src/vdom/mdnCssomObservers.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('CSSMediaRule, CSSSupportsRule, and CSSLayerBlockRule support nested cssRules, insertRule, and deleteRule', async () => {
	const {
		VirtualCSSStyleSheet,
		VirtualCSSMediaRule,
		VirtualCSSSupportsRule,
		VirtualCSSLayerBlockRule,
	} = await loadCssom();

	const sheet = new VirtualCSSStyleSheet();
	sheet.replaceSync(
		'@media (min-width: 600px) { .a { color: red; } } ' +
			'@supports (display: grid) { .g { display: grid; } } ' +
			'@layer base { .b { margin: 0px; } } ' +
			'@layer reset;',
	);

	assert.equal(sheet.cssRules.length, 4);

	const media = sheet.cssRules[0];
	assert.ok(media instanceof VirtualCSSMediaRule);
	assert.equal(Object.prototype.toString.call(media), '[object CSSMediaRule]');
	assert.equal(media.conditionText, '(min-width: 600px)');
	assert.equal(media.insertRule('.a2 { color: blue; }', 1), 1);
	assert.equal(media.cssRules[1].parentRule, media);
	assert.equal(media.cssRules[1].parentStyleSheet, sheet);
	media.deleteRule(0);
	assert.equal(media.cssRules.length, 1);
	assert.throws(
		() => media.deleteRule(1),
		(e) => e?.name === 'IndexSizeError',
	);

	const supports = sheet.cssRules[1];
	assert.ok(supports instanceof VirtualCSSSupportsRule);
	assert.equal(
		Object.prototype.toString.call(supports),
		'[object CSSSupportsRule]',
	);
	assert.equal(supports.type, 12);
	assert.equal(supports.conditionText, '(display: grid)');
	assert.equal(supports.insertRule('.g2 { gap: 4px; }', 1), 1);
	assert.equal(supports.cssRules.length, 2);
	assert.equal(supports.cssRules[1].parentRule, supports);
	assert.equal(supports.cssRules[1].parentStyleSheet, sheet);
	assert.equal(
		supports.cssText,
		'@supports (display: grid) { .g { display: grid; } .g2 { gap: 4px; } }',
	);
	supports.deleteRule(0);
	assert.equal(supports.cssRules.length, 1);

	const layerBlock = sheet.cssRules[2];
	assert.ok(layerBlock instanceof VirtualCSSLayerBlockRule);
	assert.equal(
		Object.prototype.toString.call(layerBlock),
		'[object CSSLayerBlockRule]',
	);
	assert.equal(layerBlock.type, 0);
	assert.equal(layerBlock.name, 'base');
	assert.equal(layerBlock.insertRule('.b2 { padding: 2px; }', 0), 0);
	assert.equal(layerBlock.cssRules.length, 2);
	assert.equal(layerBlock.cssRules[0].parentRule, layerBlock);
	assert.equal(layerBlock.cssRules[0].parentStyleSheet, sheet);
	assert.equal(
		layerBlock.cssText,
		'@layer base { .b2 { padding: 2px; } .b { margin: 0px; } }',
	);
	layerBlock.deleteRule(1);
	assert.equal(layerBlock.cssRules.length, 1);

	// Statement @layer rule has type 0 and no cssRules array.
	const layerStmt = sheet.cssRules[3];
	assert.equal(layerStmt.type, 0);
	assert.equal(layerStmt.cssText, '@layer reset;');
	assert.equal(layerStmt.cssRules, undefined);
});

test('CSSStyleSheet replaceSync, insertRule, and deleteRule detach removed rules and enforce bounds', async () => {
	const { VirtualCSSStyleSheet } = await loadCssom();
	const sheet = new VirtualCSSStyleSheet();
	assert.equal(sheet.insertRule('.first { color: red; }', 0), 0);
	assert.throws(
		() => sheet.insertRule('.bad { color: red; }', 2),
		(e) => e?.name === 'IndexSizeError',
	);
	assert.throws(
		() => sheet.insertRule('.a {} .b {}', 0),
		(e) => e?.name === 'SyntaxError',
	);

	const oldRule = sheet.cssRules[0];
	assert.equal(oldRule.parentStyleSheet, sheet);
	sheet.replaceSync('.next { color: green; }');
	assert.equal(oldRule.parentStyleSheet, null);
	assert.equal(sheet.cssRules.length, 1);

	const replaced = sheet.cssRules[0];
	sheet.deleteRule(0);
	assert.equal(replaced.parentStyleSheet, null);
	assert.equal(sheet.cssRules.length, 0);
	assert.throws(
		() => sheet.deleteRule(0),
		(e) => e?.name === 'IndexSizeError',
	);
});
