import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					filterHoistableFontFaces,
					resolveMaxHighPriorityImageFetches,
				} from './src/vdom/ViewportHost.ts';
				export {
					buildShadowNavigationErrorHtml,
					resolveMaxConcurrentAssetFetches,
				} from './src/vdom/ShadowFrame.ts';
			`,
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

describe('ViewportHost and ShadowFrame helpers behavioral', () => {
	test('filterHoistableFontFaces drops empty/invalid rules and optionally skips unresolved http URLs', async () => {
		const { filterHoistableFontFaces, resolveMaxHighPriorityImageFetches } =
			await loadModules();

		assert.equal(filterHoistableFontFaces(''), '');
		const css = `
			@font-face { font-family: "Good"; src: url("data:font/woff2;base64,AAAA") format("woff2"); }
			@font-face { font-family: "Remote"; src: url("https://cdn.example/font.woff2"); }
			@font-face { font-family: "NoSrc"; font-weight: 400; }
		`;
		const keptAll = filterHoistableFontFaces(css, false);
		assert.equal(keptAll.includes('"Good"'), true);
		assert.equal(keptAll.includes('"Remote"'), true);
		assert.equal(keptAll.includes('"NoSrc"'), false);

		const skipHttp = filterHoistableFontFaces(css, true);
		assert.equal(skipHttp.includes('"Good"'), true);
		assert.equal(skipHttp.includes('"Remote"'), false);

		const maxImg = resolveMaxHighPriorityImageFetches();
		assert.equal(Number.isInteger(maxImg) && maxImg >= 1, true);
	});

	test('buildShadowNavigationErrorHtml escapes URL and reason and resolveMaxConcurrentAssetFetches is positive', async () => {
		const { buildShadowNavigationErrorHtml, resolveMaxConcurrentAssetFetches } =
			await loadModules();

		const html = buildShadowNavigationErrorHtml(
			'https://example.com/<script>alert(1)</script>',
			'boom & <err>',
		);
		assert.equal(html.includes('<script>alert(1)</script>'), false);
		assert.equal(html.includes('&lt;script&gt;'), true);
		assert.equal(html.includes('boom &amp; &lt;err&gt;'), true);

		const maxAssets = resolveMaxConcurrentAssetFetches();
		assert.equal(Number.isInteger(maxAssets) && maxAssets >= 1, true);
	});
});
