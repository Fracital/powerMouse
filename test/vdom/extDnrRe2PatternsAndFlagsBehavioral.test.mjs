import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadRe2() {
	const result = await esbuild.build({
		entryPoints: ['src/extensions/dnr/re2.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileRE2, matchSpans } = await loadRe2();

describe('extensions/dnr/re2 patterns, quantifiers, escaping, and case sensitivity', () => {
	test('handles alternation, quantifiers, anchors, and escaped metacharacters', () => {
		const compiled = compileRE2(
			'^https?://(?:[a-z0-9-]+\\.)*example\\.com/(api|v[0-9]+)/item\\?id=[0-9]+$',
			{ caseSensitive: false, requireCapturing: false },
		);
		assert.equal(compiled.ok, true);
		const re = new RegExp(compiled.source, compiled.flags);
		assert.notEqual(
			matchSpans('https://a.b.example.com/api/item?id=42', re),
			null,
		);
		assert.notEqual(matchSpans('http://example.com/v2/item?id=7', re), null);
		assert.equal(matchSpans('https://exampleXcom/api/item?id=42', re), null);
		assert.equal(
			matchSpans('https://example.com/api/item?id=42&extra=1', re),
			null,
		);
	});

	test('respects case sensitivity flag and rejects invalid syntax', () => {
		const ci = compileRE2('^hello-(world|re2)$', {
			caseSensitive: false,
			requireCapturing: false,
		});
		const cs = compileRE2('^hello-(world|re2)$', {
			caseSensitive: true,
			requireCapturing: false,
		});
		assert.equal(ci.ok, true);
		assert.equal(cs.ok, true);
		const ciRe = new RegExp(ci.source, ci.flags);
		const csRe = new RegExp(cs.source, cs.flags);

		assert.notEqual(matchSpans('HELLO-WORLD', ciRe), null);
		assert.equal(matchSpans('HELLO-WORLD', csRe), null);
		assert.notEqual(matchSpans('hello-re2', csRe), null);

		const bad = compileRE2('[unclosed', {
			caseSensitive: false,
			requireCapturing: false,
		});
		assert.equal(bad.ok, false);
	});
});
