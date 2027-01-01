import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadRe2() {
	const entry = path.join(ROOT, 'src/extensions/dnr/re2.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/extensions/dnr/re2.ts compileRE2 preserves exact literal, POSIX, Unicode, and named capture matching', async () => {
	const { compileRE2 } = await loadRe2();

	const shortPat = compileRE2('hello/world', {});
	assert.equal(shortPat.ok, true);
	const shortRe = new RegExp(shortPat.source, shortPat.flags);
	assert.equal(shortRe.test('https://a.example/hello/world'), true);
	assert.equal(shortRe.test('https://a.example/other'), false);

	// Exercises codesToString short path (<= 64) on POSIX class and Unicode property.
	const posixPat = compileRE2('^[[:alpha:]]+$', { caseSensitive: true });
	assert.equal(posixPat.ok, true);
	const posixRe = new RegExp(posixPat.source, posixPat.flags);
	assert.equal(posixRe.test('abcXYZ'), true);
	assert.equal(posixRe.test('abc123'), false);

	const uniPropPat = compileRE2('^\\p{Ll}+$', { caseSensitive: true });
	assert.equal(uniPropPat.ok, true);
	const uniPropRe = new RegExp(uniPropPat.source, uniPropPat.flags);
	assert.equal(uniPropRe.test('abc'), true);
	assert.equal(uniPropRe.test('ABC'), false);

	// Exercises codesToString fast (< 4096) and TextDecoder (>= 4096) paths via named capture groups.
	const shortGroup = 'grp_short';
	const longGroup = `grp_${'a'.repeat(4200)}`;
	const namedPat = compileRE2(`(?P<${shortGroup}>foo)-(?P<${longGroup}>bar)`, {
		caseSensitive: true,
		requireCapturing: true,
		maxMem: 8192,
	});
	assert.equal(namedPat.ok, true);
	assert.equal(namedPat.groups, 2);
	const namedRe = new RegExp(namedPat.source, namedPat.flags);
	assert.equal(namedRe.test('foo-bar'), true);
	assert.equal(namedRe.test('foo-baz'), false);

	// Very long capture group name must compile and capture cleanly.
	const execMatch = namedRe.exec('foo-bar');
	assert.ok(execMatch);
	assert.equal(execMatch[1], 'foo');
	assert.equal(execMatch[2], 'bar');

	// Invalid Unicode property name (>= 4096 chars) hits codesToString TextDecoder path and fails cleanly.
	const badUniProp = compileRE2(`\\p{${'A'.repeat(4200)}}`, {
		caseSensitive: true,
	});
	assert.equal(badUniProp.ok, false);
	assert.equal(badUniProp.reason, 'syntaxError');
});
