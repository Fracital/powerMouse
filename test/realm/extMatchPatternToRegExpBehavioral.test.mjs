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

test('patternToRegExp handles <all_urls>, wildcards, ports, file://, scheme mismatch, and invalid patterns', async () => {
	const { patternToRegExp, matchesPattern, matchesGlobs } = await loadMatch();

	const allRe = patternToRegExp('<all_urls>');
	assert.ok(allRe instanceof RegExp);
	assert.equal(allRe.test('https://example.com/a'), true);
	assert.equal(allRe.test('wss://example.com/ws'), true);
	assert.equal(allRe.test('file:///tmp/x.html'), true);
	assert.equal(allRe.test('chrome://settings'), false);

	// Wildcard scheme matches http/https/ws/wss but not ftp/file.
	const starRe = patternToRegExp('*://*.example.com/app/*');
	assert.equal(starRe.test('https://sub.example.com/app/x'), true);
	assert.equal(starRe.test('http://example.com:8080/app/'), true);
	assert.equal(starRe.test('wss://a.b.example.com:443/app/1'), true);
	assert.equal(starRe.test('ftp://example.com/app/1'), false);

	// file:// permits empty host; http:// rejects empty host.
	const fileRe = patternToRegExp('file:///*');
	assert.equal(fileRe.test('file:///etc/hosts'), true);
	assert.equal(patternToRegExp('http:///path'), null);

	// Explicit port matching via host regex.
	assert.equal(
		matchesPattern('https://example.com/*', 'https://example.com:8443/p#frag'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'http://example.com/p'),
		false,
	);
	assert.equal(
		matchesPattern('*://*.example.com/*', 'https://SUB.EXAMPLE.COM/x'),
		true,
	);

	// Invalid patterns return null.
	assert.equal(patternToRegExp('invalid'), null);
	assert.equal(patternToRegExp('mailto://a@b.com/'), null);
	assert.equal(patternToRegExp('https://foo*bar/'), null);
	assert.equal(patternToRegExp('https://*./'), null);

	// matchesGlobs handles include + exclude together.
	assert.equal(
		matchesGlobs(
			['*://example.com/*'],
			['*exclude*'],
			'https://example.com/ok',
		),
		true,
	);
	assert.equal(
		matchesGlobs(
			['*://example.com/*'],
			['*exclude*'],
			'https://example.com/exclude/1',
		),
		false,
	);
});
