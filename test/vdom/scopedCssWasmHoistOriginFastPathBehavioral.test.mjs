import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { scopeCSS, clearScopedCSSCache } from './src/vdom/ScopedCSS.ts';
				export { isScopedCssWasmReady } from './src/vdom/scopedCssWasm.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('scopedCssWasm spliceUrlPatches hoisted origin fast path resolves root-relative and fallback URLs accurately', async () => {
	const { clearScopedCSSCache, isScopedCssWasmReady, scopeCSS } =
		await loadScopedCss();
	clearScopedCSSCache();

	const css = [
		'.a { background: url("/img/a.png?v=1"); }',
		'.b { background: url("/a/../b.png"); }',
		'.c { background: url("//cdn.example.net/c.png"); }',
		'.d { background: url("rel.png"); }',
		'.e { background: url("javascript:alert(1)"); }',
		'.f { background: url("/img/\\66.png"); }',
	].join('\n');

	const res = scopeCSS(css, {
		instanceId: 'w889',
		baseUrl: 'https://example.com/dir/page.html',
	});
	assert.equal(isScopedCssWasmReady(), true);
	assert.match(res.css, /https:\/\/example\.com\/img\/a\.png\?v=1/);
	assert.match(res.css, /https:\/\/example\.com\/b\.png/);
	assert.match(res.css, /https:\/\/cdn\.example\.net\/c\.png/);
	assert.match(res.css, /https:\/\/example\.com\/dir\/rel\.png/);
	assert.match(res.css, /data:,/);
	assert.match(res.css, /https:\/\/example\.com\/img\/f\.png/);
});
