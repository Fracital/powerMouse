import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				remapRootSelector,
				rewriteFontFamilyValue,
				rewriteAnimationValue,
				scopeViewportUnitsInValue,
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

describe('src/vdom/ScopedCSS.ts rewrite helpers behavioral', () => {
	test('rewriteFontFamilyValue and rewriteAnimationValue map declared names and preserve var()', async () => {
		const { rewriteFontFamilyValue, rewriteAnimationValue } =
			await loadScopedCss();

		const fontMap = new Map([['roboto', 'p1-roboto']]);
		assert.equal(
			rewriteFontFamilyValue('Roboto, Arial', new Map()),
			'Roboto, Arial',
		);
		assert.equal(
			rewriteFontFamilyValue('"Roboto", var(--f), sans-serif', fontMap),
			'"p1-roboto", var(--f), sans-serif',
		);

		const kfMap = new Map([['fadeIn', 'p1-fadeIn']]);
		assert.equal(
			rewriteAnimationValue('fadeIn 200ms ease-in', kfMap),
			'p1-fadeIn 200ms ease-in',
		);
		assert.equal(rewriteAnimationValue('other 1s', kfMap), 'other 1s');
	});

	test('remapRootSelector and scopeViewportUnitsInValue rewrite root selectors and viewport units safely', async () => {
		const { remapRootSelector, scopeViewportUnitsInValue } =
			await loadScopedCss();

		assert.equal(
			remapRootSelector('html > body .card', 'vdom-html', 'vdom-body'),
			'div:where(.vdom-html) > div:where(.vdom-body) .card',
		);
		assert.equal(
			remapRootSelector('[data-tag="html"]', 'vdom-html', 'vdom-body'),
			'[data-tag="html"]',
		);

		assert.equal(scopeViewportUnitsInValue('10px'), '10px');
		assert.equal(
			scopeViewportUnitsInValue('url("100vw.png")'),
			'url("100vw.png")',
		);
		assert.equal(scopeViewportUnitsInValue('50vw'), '50cqw');
		assert.equal(scopeViewportUnitsInValue('100vh'), '100cqh');
	});
});
