import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				clearScopedCSSCache,
				evaluateMediaQuery,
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

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	clearScopedCSSCache,
	evaluateMediaQuery,
	getScopedCSSCacheStats,
	scopeCSS,
} = mod;

describe('src/vdom/ScopedCSS.ts cache and shared-map fingerprint behavioral', () => {
	test('evaluateMediaQuery returns exact answers across env changes and >256-entry cache eviction', () => {
		const envDark = {
			width: 1024,
			height: 768,
			colorScheme: 'dark',
			mediaType: 'screen',
		};
		const envLight = { ...envDark, width: 500, colorScheme: 'light' };

		assert.equal(evaluateMediaQuery('', envDark), true);
		assert.equal(evaluateMediaQuery('all', envLight), true);
		assert.equal(evaluateMediaQuery('(min-width: 800px)', envDark), true);
		assert.equal(evaluateMediaQuery('(min-width: 800px)', envLight), false);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: dark)', envDark),
			true,
		);
		assert.equal(
			evaluateMediaQuery('(prefers-color-scheme: dark)', envLight),
			false,
		);

		for (let i = 1; i <= 300; i++) {
			assert.equal(
				evaluateMediaQuery(`(min-width: ${i}px)`, envDark),
				i <= 1024,
			);
		}
		assert.equal(evaluateMediaQuery('(min-width: 1px)', envDark), true);
		assert.equal(
			evaluateMediaQuery('(min-width: 1px)', { ...envDark, width: 0 }),
			false,
		);
	});

	test('scopeCSS tracks hits/misses and distinguishes mutated small and large shared maps', () => {
		clearScopedCSSCache();
		const css =
			'.btn { color: red; animation: pulse 1s; font-family: "MyFont"; }';
		const kf = new Map([['pulse', 'p-pulse']]);
		const fonts = new Map([['myfont', 'f-myfont']]);

		const r1 = scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		const s1 = getScopedCSSCacheStats();
		assert.equal(s1.misses, 1);
		assert.equal(s1.hits, 0);
		assert.ok(r1.css.includes('p-pulse'));

		scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		assert.equal(getScopedCSSCacheStats().hits, 1);

		// Mutating small map (<= 8 entries) must invalidate cache key.
		kf.set('pulse', 'p-pulse-v2');
		const r3 = scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		assert.equal(getScopedCSSCacheStats().misses, 2);
		assert.ok(r3.css.includes('p-pulse-v2'));

		// Large map (> 8 entries) hits cache when unchanged and misses on mutation.
		for (let i = 0; i < 15; i++) {
			kf.set(`anim-${i}`, `p-anim-${i}`);
		}
		scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		assert.equal(getScopedCSSCacheStats().misses, 3);
		scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		assert.equal(getScopedCSSCacheStats().hits, 2);

		kf.set('pulse', 'p-pulse-v3');
		const r6 = scopeCSS(css, {
			instanceId: 'fp-1',
			sharedKeyframes: kf,
			sharedFonts: fonts,
		});
		assert.equal(getScopedCSSCacheStats().misses, 4);
		assert.ok(r6.css.includes('p-pulse-v3'));
	});
});
