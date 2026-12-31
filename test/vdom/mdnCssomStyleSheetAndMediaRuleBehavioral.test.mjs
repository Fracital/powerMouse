import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualCSSMediaRule,
				VirtualCSSStyleRule,
				VirtualCSSStyleSheet,
				VirtualPerformanceObserver,
			} from './src/vdom/mdnCssomObservers.ts';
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

const {
	VirtualCSSMediaRule,
	VirtualCSSStyleRule,
	VirtualCSSStyleSheet,
	VirtualPerformanceObserver,
} = mod;

describe('src/vdom/mdnCssomObservers.ts VirtualCSSStyleSheet, rules, and VirtualPerformanceObserver behavioral', () => {
	test('VirtualCSSStyleSheet supports insertRule, deleteRule, addRule, removeRule, replaceSync, and replace', async () => {
		const sheet = new VirtualCSSStyleSheet({ media: 'screen', title: 'main' });
		assert.equal(sheet.type, 'text/css');
		assert.equal(sheet.media.mediaText, 'screen');
		assert.equal(sheet.title, 'main');

		const idx = sheet.insertRule('.a { color: red; }', 0);
		assert.equal(idx, 0);
		assert.equal(sheet.cssRules.length, 1);
		const ruleA = sheet.cssRules[0];
		assert.ok(ruleA instanceof VirtualCSSStyleRule);
		assert.equal(ruleA.selectorText, '.a');
		assert.equal(ruleA.parentStyleSheet, sheet);

		assert.equal(sheet.addRule('.b', 'display: block;'), -1);
		assert.equal(sheet.cssRules.length, 2);

		assert.throws(() => sheet.insertRule('.c {}', 99), /IndexSizeError/);
		assert.throws(() => sheet.deleteRule(99), /IndexSizeError/);

		sheet.deleteRule(0);
		assert.equal(ruleA.parentStyleSheet, null);
		assert.equal(sheet.cssRules.length, 1);

		sheet.removeRule(0);
		assert.equal(sheet.cssRules.length, 0);

		sheet.replaceSync(
			'.x { margin: 0; } @media (min-width: 500px) { .y { padding: 4px; } }',
		);
		assert.equal(sheet.cssRules.length, 2);
		const mediaRule = sheet.cssRules[1];
		assert.ok(mediaRule instanceof VirtualCSSMediaRule);
		assert.equal(mediaRule.conditionText, '(min-width: 500px)');
		assert.equal(mediaRule.cssRules.length, 1);

		mediaRule.insertRule('.z { color: blue; }', 1);
		assert.equal(mediaRule.cssRules.length, 2);
		mediaRule.deleteRule(0);
		assert.equal(mediaRule.cssRules.length, 1);

		const replaced = await sheet.replace('.only { opacity: 1; }');
		assert.equal(replaced, sheet);
		assert.equal(sheet.cssRules.length, 1);
		assert.equal(mediaRule.parentStyleSheet, null);
	});

	test('VirtualPerformanceObserver exposes supportedEntryTypes and supports observe/takeRecords/disconnect', () => {
		assert.ok(Array.isArray(VirtualPerformanceObserver.supportedEntryTypes));
		assert.ok(VirtualPerformanceObserver.supportedEntryTypes.includes('mark'));

		const obs = new VirtualPerformanceObserver(() => {});
		obs.observe({ entryTypes: ['mark', 'measure'] });
		assert.deepEqual(obs.takeRecords(), []);
		obs.disconnect();
	});
});
