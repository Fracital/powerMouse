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

describe('src/vdom/ScopedCSS.ts scopeCSS options behavioral', () => {
	test('hoists @font-face and @property rules and populates font map', () => {
		clearScopedCSSCache();
		const res = scopeCSS(
			`
			@font-face {
				font-family: "MySans";
				src: url("/fonts/mysans.woff2") format("woff2");
			}
			@property --accent {
				syntax: "<color>";
				inherits: false;
				initial-value: red;
			}
			.title {
				font-family: "MySans", sans-serif;
			}
			`,
			{
				instanceId: 'inst-1',
				baseUrl: 'https://example.com/app/',
				hoistFontFaces: true,
				hoistProperties: true,
			},
		);

		assert.equal(res.fonts.has('mysans'), true);
		const scopedFont = res.fonts.get('mysans');
		assert.ok(res.fontFacesCss.includes(scopedFont));
		assert.ok(
			res.fontFacesCss.includes('https://example.com/fonts/mysans.woff2'),
		);
		assert.ok(res.propertiesCss.includes('@property --accent'));
		assert.ok(res.css.includes(`"${scopedFont}"`));
		assert.equal(res.css.includes('@font-face'), false);
		assert.equal(res.css.includes('@property'), false);
	});

	test('collects safe @import URLs and skips unsafe schemes', () => {
		clearScopedCSSCache();
		const res = scopeCSS(
			`
			@import url("theme.css");
			@import url("javascript:alert(1)");
			.box { color: black; }
			`,
			{
				instanceId: 'inst-2',
				baseUrl: 'https://example.com/styles/',
			},
		);

		assert.deepEqual(res.imports, ['https://example.com/styles/theme.css']);
		assert.ok(res.css.includes('.box'));
	});

	test('namespaces custom properties, rewrites keyframes, and scopes viewport/rem units', () => {
		clearScopedCSSCache();
		const res = scopeCSS(
			`
			@keyframes pulse {
				from { opacity: 0; }
				to { opacity: 1; }
			}
			.hero {
				--accent: blue;
				color: var(--accent);
				height: 100vh;
				font-size: 2rem;
				animation: pulse 1s ease;
			}
			`,
			{
				instanceId: 'inst-3',
				namespaceCustomProps: true,
				scopeViewportUnits: true,
				scopeRemUnits: true,
			},
		);

		assert.equal(res.keyframes.has('pulse'), true);
		const scopedAnim = res.keyframes.get('pulse');
		assert.ok(res.css.includes(scopedAnim));
		assert.equal(res.css.includes('100vh'), false);
		assert.equal(res.css.includes('2rem'), false);
		assert.ok(res.css.includes('var(--'));
	});
});
