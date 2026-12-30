import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadRe2() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { compileRE2 } from './src/extensions/dnr/re2.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('compileRE2 translates named captures, POSIX classes, and enforces never_capture option', async () => {
	const { compileRE2 } = await loadRe2();

	const named = compileRE2('(?P<host>[[:alpha:]]+)\\.example', {
		caseSensitive: false,
		requireCapturing: true,
	});
	assert.equal(named.ok, true);
	assert.equal(named.groups, 1);
	const re = new RegExp(named.source, named.flags);
	assert.equal(re.exec('Sub.EXAMPLE')[1], 'Sub');

	const suppressed = compileRE2('(abc)', {
		caseSensitive: true,
		requireCapturing: false,
	});
	assert.equal(suppressed.ok, true);
	assert.equal(suppressed.groups, 0);
	assert.equal(
		new RegExp(suppressed.source, suppressed.flags).test('abc'),
		true,
	);
});

test('compileRE2 rejects unsupported Perl ops, bad syntax, and patterns exceeding maxMem', async () => {
	const { compileRE2 } = await loadRe2();
	const opts = { caseSensitive: true, requireCapturing: true };

	for (const bad of [
		'(?=a)',
		'(a)\\1',
		'(?P<a-b>a)',
		'abc\\',
		'[abc',
		'(abc',
		'abc)',
		'a{5,2}',
	]) {
		const res = compileRE2(bad, opts);
		assert.equal(res.ok, false, `expected failure for ${bad}`);
		assert.equal(res.reason, 'syntaxError', `expected syntaxError for ${bad}`);
	}

	const tooBig = compileRE2('(a|b){1,20}(c|d){1,20}', {
		caseSensitive: true,
		requireCapturing: false,
		maxMem: 64,
	});
	assert.equal(tooBig.ok, false);
	assert.equal(tooBig.reason, 'memoryLimitExceeded');
});
