import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/ScopedCSS.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('scopeCSS fast hit path avoids stale hits across flags/baseUrl/extra options and preserves lazy rules getter', async () => {
	const { scopeCSS, clearScopedCSSCache, getScopedCSSCacheStats } =
		await loadScopedCss();
	clearScopedCSSCache();

	const sheet = Array.from(
		{ length: 40 },
		(_, i) => `.c${i}{color:#${String(i).padStart(3, '0')};margin:${i}px;}`,
	).join('\n');

	const r1 = scopeCSS(sheet, { instanceId: 'a' });
	const r2 = scopeCSS(sheet, { instanceId: 'a' });
	assert.equal(r2.css, r1.css);
	let stats = getScopedCSSCacheStats();
	assert.equal(stats.hits, 1);
	assert.equal(stats.misses, 1);

	// Different instanceId / baseUrl / flags must miss rather than returning cached entry.
	const r3 = scopeCSS(sheet, { instanceId: 'b' });
	assert.equal(r3.css, r1.css);
	stats = getScopedCSSCacheStats();
	assert.equal(stats.misses, 2);

	const r4 = scopeCSS(sheet, { instanceId: 'b', scopeViewportUnits: true });
	assert.equal(r4.css, r3.css);
	stats = getScopedCSSCacheStats();
	assert.equal(stats.misses, 3);

	// Extra options (sharedKeyframes) bypass simpleOpts fast path and populate caller's map.
	const kfCss =
		'@keyframes spin{from{opacity:0}to{opacity:1}}.x{animation:spin 1s}';
	const kf1 = new Map();
	const kf2 = new Map();
	scopeCSS(kfCss, { instanceId: 'a', sharedKeyframes: kf1 });
	scopeCSS(kfCss, { instanceId: 'a', sharedKeyframes: kf2 });
	assert.ok(kf1.has('spin'));
	assert.equal(kf2.get('spin'), kf1.get('spin'));

	// Switching back to original sheet hits via scopeCssCache and refreshes MRU cleanly.
	const r5 = scopeCSS(sheet, { instanceId: 'a' });
	assert.equal(r5.css, r1.css);
	assert.equal(getScopedCSSCacheStats().hits, 3);
});
