import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCSS() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/ScopedCSS.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { clearScopedCSSCache, getScopedCSSCacheStats, scopeCSS } =
	await loadScopedCSS();

describe('ScopedCSS scopeCssByText fast lookup', () => {
	test('isolates options for identical css text and prevents >2KB hash collisions', () => {
		clearScopedCSSCache();
		const css = '@keyframes spin { to { transform: rotate(1turn); } }';
		const a = scopeCSS(css, { instanceId: 'tab-a' });
		const b = scopeCSS(css, { instanceId: 'tab-b' });
		const a2 = scopeCSS(css, { instanceId: 'tab-a' });
		assert.equal(a.css, a2.css);
		assert.notEqual(a.css, b.css);
		assert.equal(getScopedCSSCacheStats().entries, 2);
		assert.equal(getScopedCSSCacheStats().hits, 1);

		// Two >2KB sheets differing at an interior position outside FNV-1a samples
		const block = '.x { color: #112233; }\n';
		const sheet1 = block.repeat(140);
		const pos = 701;
		const sheet2 = sheet1.slice(0, pos) + '4' + sheet1.slice(pos + 1);
		assert.notEqual(sheet1, sheet2);
		const r1 = scopeCSS(sheet1, { instanceId: 'tab-c' });
		const r2 = scopeCSS(sheet2, { instanceId: 'tab-c' });
		assert.notEqual(r1.css, r2.css);
		const r1Hit = scopeCSS(sheet1, { instanceId: 'tab-c' });
		assert.equal(r1Hit.css, r1.css);
	});
});
