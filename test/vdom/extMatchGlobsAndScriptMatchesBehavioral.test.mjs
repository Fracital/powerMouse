import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					matchesGlobs,
					scriptMatches,
					hostPermitted,
				} from './src/extensions/match.ts';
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

test('matchesGlobs handles wildcards, single-char ?, and escapes regex metacharacters', () => {
	assert.equal(mod.matchesGlobs(undefined, undefined, 'https://a.test/'), true);
	assert.equal(
		mod.matchesGlobs(
			['https://a.test/p?ge/*'],
			['*skip*'],
			'https://a.test/page/1',
		),
		true,
	);
	assert.equal(
		mod.matchesGlobs(
			['https://a.test/p?ge/*'],
			['*skip*'],
			'https://a.test/page/skip',
		),
		false,
	);
	assert.equal(
		mod.matchesGlobs(
			['https://a.test/v1.0$'],
			undefined,
			'https://aXtest/v100',
		),
		false,
	);
});

test('scriptMatches and hostPermitted evaluate matches, exclusions, globs, and invalid URLs', () => {
	assert.equal(mod.scriptMatches({}, 'https://example.com/'), false);
	assert.equal(
		mod.scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://admin.example.com/*'],
				include_globs: ['*#sec*'],
				exclude_globs: ['*#secret*'],
			},
			'https://app.example.com/page#section',
		),
		true,
	);
	assert.equal(
		mod.scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://admin.example.com/*'],
			},
			'https://admin.example.com/page',
		),
		false,
	);
	assert.equal(
		mod.scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				include_globs: ['*#sec*'],
				exclude_globs: ['*#secret*'],
			},
			'https://app.example.com/page#secret',
		),
		false,
	);

	assert.equal(
		mod.hostPermitted(['https://*.example.com/*'], 'https://a.example.com/x'),
		true,
	);
	assert.equal(mod.hostPermitted(['<all_urls>'], 'http://other.test/'), true);
	assert.equal(mod.hostPermitted(['<all_urls>'], 'not-a-url'), false);
	assert.equal(mod.hostPermitted([], 'https://example.com/'), false);
});
