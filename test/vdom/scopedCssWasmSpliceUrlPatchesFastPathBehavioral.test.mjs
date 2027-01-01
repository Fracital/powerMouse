import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const scoped = await loadModule('src/vdom/ScopedCSS.ts');
scoped.initScopedCssWasm(fs.readFileSync('dist/scopedCss.wasm'));

describe('src/vdom/scopedCssWasm spliceUrlPatches fast path', () => {
	test('matches JS fallback exactly with baseUrl, unsafe URLs, and custom resolvers', () => {
		assert.equal(scoped.isScopedCssWasmReady(), true);
		const css = [
			'.a { background: url(/assets/bg.png); }',
			'.b { background: url(//cdn.example/x.png); }',
			'.c { background: url(javascript:alert(1)); }',
			'@font-face { font-family: F; src: url(/fonts/f.woff2); }',
		].join('\n');
		const baseUrl = 'https://example.com/app/main.css';

		scoped.clearScopedCSSCache();
		scoped.setScopedCssWasmEnabled(true);
		const wasmOut = scoped.scopeCSS(css, {
			instanceId: 'vp1',
			baseUrl,
			hoistFontFaces: true,
		});

		scoped.clearScopedCSSCache();
		scoped.setScopedCssWasmEnabled(false);
		const jsOut = scoped.scopeCSS(css, {
			instanceId: 'vp1',
			baseUrl,
			hoistFontFaces: true,
		});
		scoped.setScopedCssWasmEnabled(true);

		assert.equal(wasmOut.css, jsOut.css);
		assert.equal(wasmOut.fontFacesCss, jsOut.fontFacesCss);
		assert.ok(wasmOut.css.includes('https://example.com/assets/bg.png'));
		assert.ok(wasmOut.css.includes('https://cdn.example/x.png'));
		assert.ok(wasmOut.css.includes('data:,'));

		// Custom resolver output is still checked by isUnsafeCssUrl.
		scoped.clearScopedCSSCache();
		const custom = scoped.scopeCSS('.x{background:url(/ok.png)}', {
			instanceId: 'vp1',
			baseUrl,
			resolveUrl: () => 'javascript:evil()',
		});
		assert.ok(custom.css.includes('data:,'));
		assert.equal(custom.css.includes('javascript:'), false);
	});
});
