import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				rewriteFontFamilyValue,
				scopeRemUnitsInValue,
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

const { rewriteFontFamilyValue, scopeRemUnitsInValue } = mod;

describe('src/vdom/ScopedCSS.ts rem unit scoping and font-family rewrite behavioral', () => {
	test('scopeRemUnitsInValue rewrites rem lengths, honors custom base, and skips strings/url/identifiers', () => {
		assert.equal(scopeRemUnitsInValue('16px solid'), '16px solid');
		assert.equal(
			scopeRemUnitsInValue('1.5rem'),
			'calc(1.5 * var(--vdom-rem, 16px))',
		);
		assert.equal(scopeRemUnitsInValue('.5rem', '10px'), 'calc(.5 * 10px)');
		assert.equal(scopeRemUnitsInValue('"2rem"'), '"2rem"');
		assert.equal(
			scopeRemUnitsInValue('url(https://example.test/2rem.png)'),
			'url(https://example.test/2rem.png)',
		);
		assert.equal(scopeRemUnitsInValue('lorem'), 'lorem');
	});

	test('rewriteFontFamilyValue maps case-insensitively and preserves var() and unmapped fallbacks', () => {
		const empty = new Map();
		assert.equal(
			rewriteFontFamilyValue('Inter, sans-serif', empty),
			'Inter, sans-serif',
		);

		const map = new Map([['inter', 'vdom_inter']]);
		assert.equal(
			rewriteFontFamilyValue('"INTER", var(--fallback), sans-serif', map),
			'"vdom_inter", var(--fallback), sans-serif',
		);
		assert.equal(
			rewriteFontFamilyValue('Inter, monospace', map),
			'"vdom_inter", monospace',
		);
	});
});
