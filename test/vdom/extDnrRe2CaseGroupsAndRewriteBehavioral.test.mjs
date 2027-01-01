import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadRe2() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compileRE2,
					checkRewriteString,
					matchSpans,
					replaceFirst,
				} from './src/extensions/dnr/re2.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { compileRE2, checkRewriteString, matchSpans, replaceFirst } =
	await loadRe2();

describe('extensions/dnr/re2.ts compilation, spans, and rewrite helpers', () => {
	test('compileRE2 enforces case options, inline flags, and rejects unsupported JS constructs', () => {
		const cs = compileRE2('abc', {
			caseSensitive: true,
			requireCapturing: false,
		});
		assert.equal(cs.ok, true);
		const csRe = new RegExp(cs.source, cs.flags);
		assert.equal(csRe.test('abc'), true);
		assert.equal(csRe.test('ABC'), false);

		const ci = compileRE2('(?i)abc', {
			caseSensitive: true,
			requireCapturing: false,
		});
		assert.equal(ci.ok, true);
		const ciRe = new RegExp(ci.source, ci.flags);
		assert.equal(ciRe.test('AbC'), true);

		assert.equal(
			compileRE2('(a)\\1', { caseSensitive: true, requireCapturing: true }).ok,
			false,
		);
		assert.equal(
			compileRE2('a(?=b)', { caseSensitive: true, requireCapturing: false }).ok,
			false,
		);
		assert.equal(
			compileRE2('(?<=a)b', { caseSensitive: true, requireCapturing: false })
				.ok,
			false,
		);
	});

	test('checkRewriteString, matchSpans, and replaceFirst handle capture groups and escaping', () => {
		assert.equal(checkRewriteString('\\0-\\1-\\\\', 1), true);
		assert.equal(checkRewriteString('\\2', 1), false);
		assert.equal(checkRewriteString('bad\\', 1), false);

		const compiled = compileRE2('item-([0-9]+)', {
			caseSensitive: true,
			requireCapturing: true,
		});
		assert.equal(compiled.ok, true);
		assert.equal(compiled.groups, 1);

		const re = new RegExp(compiled.source, compiled.flags);
		const spans = matchSpans('xx item-42 yy item-99', re);
		assert.deepEqual(spans, [3, 10, 8, 10]);
		assert.equal(matchSpans('no match', re), null);

		const replaced = replaceFirst(
			'xx item-42 yy item-99',
			re,
			'[\\1/\\0/\\\\]',
		);
		assert.equal(replaced, 'xx [42/item-42/\\] yy item-99');
		assert.equal(replaceFirst('no match', re, '[\\1]'), null);
	});
});
