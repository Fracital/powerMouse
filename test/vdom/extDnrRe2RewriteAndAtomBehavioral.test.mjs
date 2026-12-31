import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadRe2() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					checkRewriteString,
					compileRE2,
					matchSpans,
					replaceFirst,
				} from './src/extensions/dnr/re2.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('checkRewriteString validates escapes and group bounds strictly', async () => {
	const { checkRewriteString } = await loadRe2();

	assert.equal(checkRewriteString('plain', 0), true);
	assert.equal(checkRewriteString('\\0', 0), true);
	assert.equal(checkRewriteString('\\\\', 0), true);
	assert.equal(checkRewriteString('a\\1b', 1), true);
	assert.equal(checkRewriteString('a\\2b', 1), false);
	assert.equal(checkRewriteString('trailing\\', 9), false);
	assert.equal(checkRewriteString('\\a', 9), false);
	assert.equal(checkRewriteString('\\\\1', 0), true);
});

test('matchSpans and replaceFirst handle RegExp flags, optional groups, invalid rewrites, and Pike VM syntax errors', async () => {
	const { matchSpans, replaceFirst } = await loadRe2();

	// Global/sticky RegExp flags are stripped so matchSpans always finds leftmost-first match.
	const globalRe = /(ab)(c)?/g;
	globalRe.lastIndex = 10;
	assert.deepEqual(matchSpans('zzabzz', globalRe), [2, 4, 2, 4, -1, -1]);

	// RegExp already carrying `d` flag (without g/y) runs directly.
	assert.deepEqual(matchSpans('hello 42', /([0-9]+)/d), [6, 8, 6, 8]);

	// Optional unmatched group expands to empty string; escaped backslash emits literal `\`.
	assert.equal(
		replaceFirst('zzabzz', /(ab)(c)?/, '\\1|\\2|\\\\|\\0'),
		'zzab||\\|abzz',
	);

	// Out-of-range group reference or unknown escape returns null.
	assert.equal(replaceFirst('ab', /(a)/, '\\2'), null);
	assert.equal(replaceFirst('ab', /(a)/, '\\x'), null);
	assert.equal(replaceFirst('ab', /zzz/, '\\0'), null);

	// Invalid RE2Pattern returns null from matchSpans and replaceFirst.
	const bad = {
		pattern: '(unclosed',
		options: { caseSensitive: true, requireCapturing: true },
	};
	assert.equal(matchSpans('abc', bad), null);
	assert.equal(replaceFirst('abc', bad, '\\0'), null);

	// Pike VM handles word boundaries and line anchors accurately.
	const boundary = {
		pattern: '\\b(cat)\\b',
		options: { caseSensitive: false, requireCapturing: true },
	};
	assert.deepEqual(matchSpans('bobcat CAT dog', boundary), [7, 10, 7, 10]);
});

test('compileRE2 distinguishes syntaxError from memoryLimitExceeded', async () => {
	const { compileRE2 } = await loadRe2();

	const syn = compileRE2('[abc', {
		caseSensitive: true,
		requireCapturing: false,
	});
	assert.equal(syn.ok, false);
	assert.equal(syn.reason, 'syntaxError');

	const tooBig = compileRE2('a{100}b{100}', {
		caseSensitive: true,
		requireCapturing: false,
		maxMem: 16,
	});
	assert.equal(tooBig.ok, false);
	assert.equal(tooBig.reason, 'memoryLimitExceeded');

	const ok = compileRE2('^(foo)(bar)$', {
		caseSensitive: false,
		requireCapturing: true,
	});
	assert.equal(ok.ok, true);
	assert.equal(ok.groups, 2);
	assert.equal(ok.flags, 'i');
	assert.equal(ok.required.includes('foobar'), true);
});
