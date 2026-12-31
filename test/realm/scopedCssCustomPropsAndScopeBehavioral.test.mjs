import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				namespaceCustomPropertiesInValue,
				scopeCSS,
				clearScopedCSSCache,
				getScopedCSSCacheStats,
			} from './src/vdom/ScopedCSS.ts';`,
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

describe('src/vdom/ScopedCSS.ts custom properties and scopeCSS behavioral', () => {
	test('namespaceCustomPropertiesInValue rewrites nested var() names and skips strings and already-prefixed names', async () => {
		const { namespaceCustomPropertiesInValue } = await loadScopedCss();

		assert.equal(
			namespaceCustomPropertiesInValue('12px solid red', 'p1'),
			'12px solid red',
		);
		assert.equal(
			namespaceCustomPropertiesInValue('var(--fg, var(--p1-bg))', 'p1'),
			'var(--p1-fg, var(--p1-bg))',
		);
		assert.equal(
			namespaceCustomPropertiesInValue('var(--a, var(--b, #fff))', 'p1'),
			'var(--p1-a, var(--p1-b, #fff))',
		);
		assert.equal(
			namespaceCustomPropertiesInValue('"var(--quoted)"', 'p1'),
			'"var(--quoted)"',
		);
		assert.equal(
			namespaceCustomPropertiesInValue('myvar(--x)', 'p1'),
			'myvar(--x)',
		);
	});

	test('scopeCSS caches repeated results and strips leading comments end-to-end', async () => {
		const { scopeCSS, clearScopedCSSCache, getScopedCSSCacheStats } =
			await loadScopedCss();

		clearScopedCSSCache();
		const css =
			'/* leading */ :root { --accent: red; } .btn { color: var(--accent); }';
		const opts = { instanceId: 't1', namespaceCustomProps: true };

		const first = scopeCSS(css, opts);
		const afterMiss = getScopedCSSCacheStats();
		const second = scopeCSS(css, opts);
		const afterHit = getScopedCSSCacheStats();

		assert.equal(first.css, second.css);
		assert.equal(first.css.includes('--vdom-t1-accent'), true);
		assert.equal(first.css.includes('var(--vdom-t1-accent)'), true);
		assert.equal(afterMiss.misses >= 1, true);
		assert.equal(afterHit.hits, afterMiss.hits + 1);
	});
});
