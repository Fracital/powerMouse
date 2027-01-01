import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { scopeCSS, getScopedCSSCacheStats } from './src/vdom/ScopedCSS.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('scopeCSS: cache hits skip delete/set, isolate callers, and keep 512 entries without thrashing', async () => {
	const { scopeCSS, getScopedCSSCacheStats } = await loadScopedCss();

	const css = '.card { color: red; } .btn { display: inline-flex; }';
	const opts = { instanceId: 'i1' };
	const r1 = scopeCSS(css, opts);
	const r2 = scopeCSS(css, opts);
	assert.equal(r1.css, r2.css);
	assert.deepEqual(r1.imports, r2.imports);
	// mutating returned imports/maps must not corrupt cached entry
	r1.imports.push('https://evil.example/x.css');
	const r3 = scopeCSS(css, opts);
	assert.equal(r3.imports.length, 0);

	// 128 distinct small sheets fit without eviction (cap is 512)
	const before = getScopedCSSCacheStats();
	const sheets = [];
	for (let i = 0; i < 128; i++) {
		const s = `.item-${i} { padding: ${i}px; }`;
		sheets.push(s);
		scopeCSS(s, opts);
	}
	const afterMiss = getScopedCSSCacheStats();
	for (let i = 0; i < 128; i++) {
		scopeCSS(sheets[i], opts);
	}
	const afterHit = getScopedCSSCacheStats();
	assert.equal(afterHit.hits - afterMiss.hits, 128);
	assert.equal(afterHit.maxEntries, 512);
	assert.equal(afterHit.evictions, before.evictions);
});
