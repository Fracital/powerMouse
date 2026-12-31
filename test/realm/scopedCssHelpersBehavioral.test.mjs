import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				makeSafeCssPrefix,
				namespaceCustomPropertyName,
				resolveRootFontSizeForRem,
				scopeRemUnitsInValue,
				buildHostResetCSS,
				clearScopedCSSCache,
				getScopedCSSCacheStats,
			} from './src/vdom/ScopedCSS.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/ScopedCSS.ts helpers behavioral', () => {
	test('makeSafeCssPrefix, namespaceCustomPropertyName, and cache stats work cleanly', async () => {
		const {
			makeSafeCssPrefix,
			namespaceCustomPropertyName,
			clearScopedCSSCache,
			getScopedCSSCacheStats,
		} = await loadScopedCss();

		assert.equal(makeSafeCssPrefix('tab:1/a b'), 'vdom-tab_1_a_b');
		assert.equal(namespaceCustomPropertyName('color', 'p1'), 'color');
		assert.equal(namespaceCustomPropertyName('--bg', 'p1'), '--p1-bg');
		assert.equal(namespaceCustomPropertyName('--p1-bg', 'p1'), '--p1-bg');

		clearScopedCSSCache();
		const stats = getScopedCSSCacheStats();
		assert.equal(stats.entries, 0);
		assert.equal(stats.bytes, 0);
	});

	test('resolveRootFontSizeForRem, scopeRemUnitsInValue, and buildHostResetCSS handle units and strings', async () => {
		const {
			resolveRootFontSizeForRem,
			scopeRemUnitsInValue,
			buildHostResetCSS,
		} = await loadScopedCss();

		assert.equal(resolveRootFontSizeForRem(''), null);
		assert.equal(resolveRootFontSizeForRem('inherit'), null);
		assert.equal(resolveRootFontSizeForRem('var(--sz)'), null);
		assert.equal(resolveRootFontSizeForRem('62.5%'), '10px');
		assert.equal(resolveRootFontSizeForRem('1.25em'), '20px');
		assert.equal(resolveRootFontSizeForRem('2rem'), '32px');

		assert.equal(scopeRemUnitsInValue('12px solid red'), '12px solid red');
		assert.equal(
			scopeRemUnitsInValue('1.5rem'),
			'calc(1.5 * var(--vdom-rem, 16px))',
		);
		assert.equal(scopeRemUnitsInValue('url("2rem.png")'), 'url("2rem.png")');
		assert.equal(scopeRemUnitsInValue('"1rem"'), '"1rem"');

		const reset = buildHostResetCSS();
		assert.equal(typeof reset, 'string');
		assert.equal(reset.length > 0, true);
	});
});
