import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('checkRewriteString validates escapes and capturing group bounds', () => {
	assert.equal(mod.checkRewriteString('https://a.test/\\1/\\0/\\\\', 1), true);
	assert.equal(mod.checkRewriteString('\\2', 1), false);
	assert.equal(mod.checkRewriteString('\\', 2), false);
	assert.equal(mod.checkRewriteString('\\a', 2), false);
});

test('matchSpans and replaceFirst work on RegExp and RE2Pattern inputs', () => {
	assert.deepEqual(
		mod.matchSpans('foo123bar', /([0-9]+)(z)?/),
		[3, 6, 3, 6, -1, -1],
	);
	assert.equal(mod.matchSpans('abcdef', /xyz/), null);

	assert.equal(
		mod.replaceFirst(
			'https://old.test/item/42',
			/https:\/\/old\.test\/item\/(\d+)/,
			'https://new.test/$1=\\1\\\\',
		),
		'https://new.test/$1=42\\',
	);
	assert.equal(mod.replaceFirst('nope', /(\d+)/, '\\1'), null);
	assert.equal(mod.replaceFirst('123', /(\d+)/, '\\2'), null);

	const re2Pat = {
		pattern: '^(https)://([^/]+)(/.*)$',
		options: { caseSensitive: false, requireCapturing: true },
	};
	assert.deepEqual(
		mod.matchSpans('HTTPS://EXAMPLE.COM/a/b', re2Pat),
		[0, 23, 0, 5, 8, 19, 19, 23],
	);
	assert.equal(
		mod.replaceFirst('https://old.test/p', re2Pat, '\\1://mirror.test\\3'),
		'https://mirror.test/p',
	);

	const noCapPat = {
		pattern: '^(https)://([^/]+)(/.*)$',
		options: { caseSensitive: false, requireCapturing: false },
	};
	assert.deepEqual(
		mod.matchSpans('HTTPS://EXAMPLE.COM/a/b', noCapPat),
		[0, 23],
	);
	assert.equal(
		mod.replaceFirst('https://old.test/p', noCapPat, '\\1://mirror.test\\3'),
		null,
	);
});
