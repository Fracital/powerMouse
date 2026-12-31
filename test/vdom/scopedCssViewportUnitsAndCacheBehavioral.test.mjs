import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				clearScopedCSSCache,
				getScopedCSSCacheStats,
				scopeCSS,
				scopeViewportUnitsInValue,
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

const {
	clearScopedCSSCache,
	getScopedCSSCacheStats,
	scopeCSS,
	scopeViewportUnitsInValue,
} = mod;

describe('src/vdom/ScopedCSS.ts viewport unit scoping and cache stats behavioral', () => {
	test('scopeViewportUnitsInValue rewrites viewport units and skips strings and url()', () => {
		assert.equal(scopeViewportUnitsInValue('12px solid red'), '12px solid red');
		assert.equal(scopeViewportUnitsInValue('100vw'), '100cqw');
		assert.equal(scopeViewportUnitsInValue('50vh'), '50cqh');
		assert.equal(scopeViewportUnitsInValue('10vmin'), '10cqmin');
		assert.equal(scopeViewportUnitsInValue('20vmax'), '20cqmax');
		assert.equal(scopeViewportUnitsInValue('100dvw'), '100cqw');
		assert.equal(scopeViewportUnitsInValue('100dvh'), '100cqh');

		assert.equal(scopeViewportUnitsInValue('"100vw"'), '"100vw"');
		assert.equal(
			scopeViewportUnitsInValue('url(https://example.test/100vw.png)'),
			'url(https://example.test/100vw.png)',
		);
		assert.equal(
			scopeViewportUnitsInValue('calc(100vw - 2rem)'),
			'calc(100cqw - 2rem)',
		);
	});

	test('clearScopedCSSCache and getScopedCSSCacheStats track hits, misses, and reset cleanly', () => {
		clearScopedCSSCache();
		let stats = getScopedCSSCacheStats();
		assert.equal(stats.entries, 0);
		assert.equal(stats.bytes, 0);
		assert.equal(stats.hits, 0);
		assert.equal(stats.misses, 0);

		const css = '.card { width: 100%; }';
		scopeCSS(css, { instanceId: 'vp1' });
		stats = getScopedCSSCacheStats();
		assert.equal(stats.entries, 1);
		assert.equal(stats.misses, 1);
		assert.equal(stats.hits, 0);
		assert.equal(stats.bytes > 0, true);

		scopeCSS(css, { instanceId: 'vp1' });
		stats = getScopedCSSCacheStats();
		assert.equal(stats.hits, 1);
		assert.equal(stats.misses, 1);

		clearScopedCSSCache();
		stats = getScopedCSSCacheStats();
		assert.equal(stats.entries, 0);
		assert.equal(stats.bytes, 0);
		assert.equal(stats.hits, 0);
		assert.equal(stats.misses, 0);
	});
});
