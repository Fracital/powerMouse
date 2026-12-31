import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				makeSafeCssPrefix,
				namespaceCustomPropertyName,
				namespaceCustomPropertiesInValue,
				resolveRootFontSizeForRem,
			} from './src/vdom/ScopedCSS.ts';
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
	makeSafeCssPrefix,
	namespaceCustomPropertyName,
	namespaceCustomPropertiesInValue,
	resolveRootFontSizeForRem,
} = mod;

describe('src/vdom/ScopedCSS.ts custom property namespacing and root font-size behavioral', () => {
	test('makeSafeCssPrefix, namespaceCustomPropertyName, and namespaceCustomPropertiesInValue', () => {
		const prefix = makeSafeCssPrefix('tab:1.a/b-2');
		assert.equal(prefix, 'vdom-tab_1_a_b-2');

		assert.equal(namespaceCustomPropertyName('color', prefix), 'color');
		assert.equal(
			namespaceCustomPropertyName('--accent', prefix),
			`--${prefix}-accent`,
		);
		assert.equal(
			namespaceCustomPropertyName(`--${prefix}-accent`, prefix),
			`--${prefix}-accent`,
		);

		assert.equal(namespaceCustomPropertiesInValue('--raw', prefix), '--raw');
		assert.equal(
			namespaceCustomPropertiesInValue(
				`var(--a, var(--${prefix}-b, "var(--c)"))`,
				prefix,
			),
			`var(--${prefix}-a, var(--${prefix}-b, "var(--c)"))`,
		);
	});

	test('resolveRootFontSizeForRem handles keywords, %, em/rem, and unresolvable values', () => {
		assert.equal(resolveRootFontSizeForRem('   '), null);
		assert.equal(resolveRootFontSizeForRem('inherit'), null);
		assert.equal(resolveRootFontSizeForRem('smaller'), null);
		assert.equal(resolveRootFontSizeForRem('larger'), null);
		assert.equal(resolveRootFontSizeForRem('var(--fs)'), null);
		assert.equal(resolveRootFontSizeForRem('medium'), '16px');
		assert.equal(resolveRootFontSizeForRem('62.5%'), '10px');
		assert.equal(resolveRootFontSizeForRem('-10%'), null);
		assert.equal(resolveRootFontSizeForRem('1.25em'), '20px');
		assert.equal(resolveRootFontSizeForRem('1.5rem'), '24px');
		assert.equal(resolveRootFontSizeForRem('-1rem'), null);
	});
});
