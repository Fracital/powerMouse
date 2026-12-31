import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				clearScopedCSSCache,
				scopeCSS,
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

const { clearScopedCSSCache, scopeCSS } = mod;

describe('src/vdom/ScopedCSS.ts scopeCSS mediaEnv and shadowRootMode behavioral', () => {
	test('mediaEnv unwraps matching @media blocks and omits non-matching blocks', () => {
		clearScopedCSSCache();
		const css = `
			.base { display: block; }
			@media (min-width: 800px) {
				.wide { display: grid; }
			}
			@media (max-width: 600px) {
				.narrow { display: flex; }
			}
			@media (prefers-color-scheme: dark) {
				.dark-only { color: white; }
			}
			@media print {
				.print-only { color: black; }
			}
		`;
		const desktopDark = scopeCSS(css, {
			instanceId: 'media-1',
			mediaEnv: {
				width: 1024,
				height: 768,
				colorScheme: 'dark',
				mediaType: 'screen',
			},
		});
		assert.equal(desktopDark.hasMediaRules, true);
		assert.ok(desktopDark.css.includes('.base'));
		assert.ok(desktopDark.css.includes('.wide'));
		assert.ok(desktopDark.css.includes('.dark-only'));
		assert.equal(desktopDark.css.includes('.narrow'), false);
		assert.equal(desktopDark.css.includes('.print-only'), false);
		assert.equal(desktopDark.css.includes('@media'), false);

		const mobileLight = scopeCSS(css, {
			instanceId: 'media-1',
			mediaEnv: {
				width: 390,
				height: 844,
				colorScheme: 'light',
				mediaType: 'screen',
			},
		});
		assert.ok(mobileLight.css.includes('.narrow'));
		assert.equal(mobileLight.css.includes('.wide'), false);
		assert.equal(mobileLight.css.includes('.dark-only'), false);
		assert.equal(mobileLight.css.includes('.print-only'), false);
	});

	test('shadowRootMode remaps :host-context and skips root --vdom-rem emission', () => {
		clearScopedCSSCache();
		const res = scopeCSS(
			`
			html { font-size: 20px; }
			:host-context(html) .label { font-size: 2rem; }
			.plain { padding: 1.5rem; }
			`,
			{
				instanceId: 'shadow-1',
				shadowRootMode: true,
				scopeRemUnits: true,
			},
		);

		assert.ok(res.css.includes('html { font-size: 20px; }'));
		assert.ok(res.css.includes('--vdom-rem: 20px') === false);
		assert.ok(res.css.includes('calc(2 * var(--vdom-rem, 16px))'));
		assert.ok(res.css.includes('calc(1.5 * var(--vdom-rem, 16px))'));
		assert.ok(res.css.includes(':host-context(div:where(.vdom-html))'));
	});
});
