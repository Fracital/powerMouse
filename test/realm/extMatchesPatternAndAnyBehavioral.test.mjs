import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/extensions/match.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('matchesPattern and matchesAny handle wildcards, bare URL stripping, and misses', async () => {
	const { matchesPattern, matchesAny } = await loadMatch();

	assert.equal(matchesPattern('<all_urls>', 'https://a.example/x?y=1#z'), true);
	assert.equal(matchesPattern('<all_urls>', 'not-a-url'), false);

	// Credentials and fragments are stripped before matching
	assert.equal(
		matchesPattern(
			'https://example.com/api/*',
			'https://user:pass@example.com/api/v1?k=1#frag',
		),
		true,
	);
	assert.equal(
		matchesPattern('*://*.example.com/docs/*', 'wss://a.b.example.com/docs/p'),
		true,
	);
	assert.equal(
		matchesPattern('*://*.example.com/docs/*', 'ftp://a.example.com/docs/p'),
		false,
	);
	assert.equal(matchesPattern('invalid', 'https://example.com/'), false);
	assert.equal(
		matchesPattern('https://example.com/api/*', 'https://other.com/api/v1'),
		false,
	);

	assert.equal(matchesAny(undefined, 'https://example.com/'), false);
	assert.equal(matchesAny([], 'https://example.com/'), false);
	assert.equal(
		matchesAny(
			['https://a.example/*', 'https://b.example/path/*'],
			'https://b.example/path/item',
		),
		true,
	);
	assert.equal(
		matchesAny(
			['https://a.example/*', 'https://b.example/path/*'],
			'https://c.example/',
		),
		false,
	);
});

test('matchesGlobs, scriptMatches, and hostPermitted enforce include/exclude rules', async () => {
	const { matchesGlobs, scriptMatches, hostPermitted } = await loadMatch();

	assert.equal(matchesGlobs(undefined, undefined, 'https://a.example/x'), true);
	assert.equal(
		matchesGlobs(['*://a.example/*'], ['*admin*'], 'https://a.example/home'),
		true,
	);
	assert.equal(
		matchesGlobs(['*://a.example/*'], ['*admin*'], 'https://a.example/admin'),
		false,
	);

	assert.equal(scriptMatches({}, 'https://a.example/'), false);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://deny.example.com/*'],
				include_globs: ['*page*'],
				exclude_globs: ['*secret*'],
			},
			'https://app.example.com/page1',
		),
		true,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://*.example.com/*'],
				exclude_matches: ['https://deny.example.com/*'],
			},
			'https://deny.example.com/page1',
		),
		false,
	);

	assert.equal(
		hostPermitted(
			new Set(['tabs', 'https://allowed.example/*']),
			'https://allowed.example/a',
		),
		true,
	);
	assert.equal(
		hostPermitted(
			new Set(['tabs', 'https://allowed.example/*']),
			'https://blocked.example/a',
		),
		false,
	);
	assert.equal(hostPermitted(new Set(['<all_urls>']), 'bad-url'), false);
});
