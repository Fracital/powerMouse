import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					hostPermitted,
					matchesAny,
					matchesGlobs,
					matchesPattern,
					patternToRegExp,
					scriptMatches,
				} from './src/extensions/match.ts';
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

test('patternToRegExp, matchesPattern, and matchesAny handle schemes, wildcards, credentials, and fragments', async () => {
	const { matchesAny, matchesPattern, patternToRegExp } = await loadMatch();

	assert.ok(patternToRegExp('<all_urls>'));
	assert.ok(patternToRegExp('file:///*'));
	assert.equal(patternToRegExp('https:///*'), null);
	assert.equal(patternToRegExp('https://*foo.test/*'), null);
	assert.equal(patternToRegExp('https://*./*'), null);
	assert.equal(patternToRegExp('chrome://settings/*'), null);

	// Credentials and fragment are stripped before matching.
	assert.equal(
		matchesPattern(
			'https://*.example.test/p/*',
			'https://user:pass@sub.example.test:8443/p/item#section',
		),
		true,
	);
	assert.equal(matchesPattern('<all_urls>', 'data:text/plain,hi'), false);
	assert.equal(matchesPattern('<all_urls>', 'not a url'), false);
	assert.equal(matchesAny(undefined, 'https://a.test/'), false);
	assert.equal(matchesAny([], 'https://a.test/'), false);
	assert.equal(
		matchesAny(['http://a.test/*', '*://b.test/*'], 'wss://b.test/ws'),
		true,
	);
});

test('matchesGlobs, scriptMatches, and hostPermitted enforce include/exclude rules and skip non-host permissions', async () => {
	const { hostPermitted, matchesGlobs, scriptMatches } = await loadMatch();

	assert.equal(matchesGlobs(undefined, undefined, 'https://a.test/'), true);
	assert.equal(
		matchesGlobs(['https://a.test/p?x=*'], ['*skip*'], 'https://a.test/p1x=ok'),
		true,
	);
	assert.equal(
		matchesGlobs(['https://a.test/*'], ['*skip*'], 'https://a.test/skip/1'),
		false,
	);
	// Regex metacharacters in globs are escaped literally.
	assert.equal(
		matchesGlobs(['https://a.test/v1.0/*'], undefined, 'https://a.test/v1X0/a'),
		false,
	);

	assert.equal(scriptMatches({}, 'https://a.test/'), false);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.test/*'],
				exclude_matches: ['https://admin.example.test/*'],
				include_globs: ['*/app/*'],
				exclude_globs: ['*debug*'],
			},
			'https://www.example.test/app/home',
		),
		true,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.test/*'],
				exclude_matches: ['https://admin.example.test/*'],
			},
			'https://admin.example.test/app/home',
		),
		false,
	);

	assert.equal(
		hostPermitted(['storage', 'tabs', 'https://a.test/*'], 'https://a.test/p'),
		true,
	);
	assert.equal(hostPermitted(['storage', 'tabs'], 'https://a.test/p'), false);
	assert.equal(hostPermitted(['<all_urls>'], 'not-a-url'), false);
});
