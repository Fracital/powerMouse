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
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('patternToRegExp and matchesPattern cover invalid hosts, ports, file://, credentials, and fragments', async () => {
	const { matchesAny, matchesPattern, patternToRegExp } = await loadMatch();

	assert.equal(patternToRegExp('https://sub.*.example.com/*'), null);
	assert.equal(patternToRegExp('https://foo*/path'), null);
	assert.equal(patternToRegExp('https:///*'), null);
	assert.equal(patternToRegExp('chrome://settings/*'), null);

	assert.equal(matchesPattern('file:///*', 'file:///tmp/a.html'), true);
	assert.equal(
		matchesPattern(
			'*://*.example.com/*',
			'https://user:pw@a.example.com:8443/x#frag',
		),
		true,
	);
	assert.equal(matchesPattern('<all_urls>', 'wss://socket.example/live'), true);
	assert.equal(matchesPattern('<all_urls>', 'chrome://settings'), false);
	assert.equal(matchesAny(undefined, 'https://a.test/'), false);
	assert.equal(matchesAny(['https://a.test/*'], 'not-a-url'), false);
});

test('matchesGlobs, scriptMatches, and hostPermitted enforce includes, excludes, and non-host permissions', async () => {
	const { hostPermitted, matchesGlobs, scriptMatches } = await loadMatch();

	assert.equal(
		matchesGlobs(['https://a.test/p?'], undefined, 'https://a.test/p1'),
		true,
	);
	assert.equal(
		matchesGlobs(['https://a.test/p?'], ['*p2*'], 'https://a.test/p2'),
		false,
	);
	assert.equal(
		matchesGlobs(undefined, ['*secret*'], 'https://a.test/ok'),
		true,
	);

	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://admin.example.com/*'],
				include_globs: ['*app*'],
				exclude_globs: ['*debug=1*'],
			},
			'https://www.example.com/app/home',
		),
		true,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://admin.example.com/*'],
			},
			'https://admin.example.com/app',
		),
		false,
	);
	assert.equal(scriptMatches({}, 'https://example.com/'), false);

	assert.equal(
		hostPermitted(['tabs', 'storage'], 'https://example.com/'),
		false,
	);
	assert.equal(
		hostPermitted(
			['tabs', 'https://*.example.com/*'],
			'https://a.example.com/x',
		),
		true,
	);
	assert.equal(hostPermitted(['<all_urls>'], 'bad-url'), false);
});
