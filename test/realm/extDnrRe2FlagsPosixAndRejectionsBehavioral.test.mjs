import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRe2() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/extensions/dnr/re2.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('compileRE2 supports inline flags, \\A..\\z anchors, and POSIX [[:alpha:]]', async () => {
	const { compileRE2, matchSpans } = await loadRe2();

	const toRe = (res) => {
		assert.equal(res.ok, true);
		return new RegExp(res.source, res.flags);
	};

	const ci = toRe(compileRE2('(?i)foo(?-i)BAR', { caseSensitive: true }));
	assert.ok(matchSpans('FoOBAR', ci));
	assert.equal(matchSpans('foobar', ci), null);

	const ml = toRe(compileRE2('(?m)^line$', { caseSensitive: true }));
	assert.ok(matchSpans('a\nline\nb', ml));

	const dotall = toRe(compileRE2('(?s)a.b', { caseSensitive: true }));
	assert.ok(matchSpans('a\nb', dotall));

	const anchors = toRe(compileRE2('\\Aabc\\z', { caseSensitive: true }));
	assert.ok(matchSpans('abc', anchors));
	assert.equal(matchSpans('a\nabc\nb', anchors), null);

	const posix = toRe(compileRE2('^[[:alpha:]]+$', { caseSensitive: true }));
	assert.ok(matchSpans('HelloWorld', posix));
	assert.equal(matchSpans('abc123', posix), null);
});

test('compileRE2 rejects backreferences, lookarounds, excessive repeats, and unclosed parens; checkRewriteString enforces bounds', async () => {
	const { compileRE2, checkRewriteString } = await loadRe2();

	for (const bad of [
		'(a)\\1',
		'(?=a)',
		'(?!a)',
		'(?<=a)',
		'(?<!a)',
		'a{1,2000}',
		'(unclosed',
	]) {
		const res = compileRE2(bad, { caseSensitive: true });
		assert.equal(res.ok, false, `expected RE2 rejection for ${bad}`);
	}

	assert.equal(checkRewriteString('ok \\0 \\1 \\2', 2), true);
	assert.equal(checkRewriteString('bad \\3', 2), false);
});
