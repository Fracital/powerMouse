import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					clearScopedCSSCache,
					getScopedCSSCacheStats,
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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('scopeCSS cache retains up to 512 small stylesheets without thrashing and enforces the cap past 512', async () => {
	const { clearScopedCSSCache, getScopedCSSCacheStats, scopeCSS } =
		await loadScopedCss();
	clearScopedCSSCache();

	for (let i = 0; i < 256; i++) {
		scopeCSS(`.s-${i} { color: red; }`, { instanceId: `p${i}` });
	}
	const mid = getScopedCSSCacheStats();
	assert.equal(mid.entries, 256);

	for (let i = 256; i < 550; i++) {
		scopeCSS(`.s-${i} { color: blue; }`, { instanceId: `p${i}` });
	}
	const full = getScopedCSSCacheStats();
	assert.equal(full.entries, 512);
});
