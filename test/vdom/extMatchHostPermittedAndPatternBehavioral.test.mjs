import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					hostPermitted,
					matchesAny,
					matchesPattern,
					patternToRegExp,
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

test('patternToRegExp handles all_urls, wildcard schemes/hosts, file scheme, and rejects invalid patterns', () => {
	assert.ok(mod.patternToRegExp('<all_urls>'));
	assert.ok(mod.patternToRegExp('file:///*'));
	assert.equal(mod.patternToRegExp('https:///*'), null);
	assert.equal(mod.patternToRegExp('https://foo*bar/*'), null);
	assert.equal(mod.patternToRegExp('https://*./*'), null);
	assert.equal(mod.patternToRegExp('chrome://extensions/*'), null);

	const anyScheme = mod.patternToRegExp('*://*.example.com/*');
	assert.ok(anyScheme);
	assert.equal(anyScheme.test('https://example.com/a'), true);
	assert.equal(anyScheme.test('wss://sub.example.com:8443/ws'), true);
	assert.equal(anyScheme.test('ftp://example.com/file'), false);
});

test('matchesPattern, matchesAny, and hostPermitted strip credentials/fragments and ignore non-URL permissions', () => {
	assert.equal(
		mod.matchesPattern(
			'https://example.com/p?x=1',
			'https://user:pass@example.com/p?x=1#frag',
		),
		true,
	);
	assert.equal(mod.matchesPattern('https://example.com/*', 'not-a-url'), false);
	assert.equal(mod.matchesAny(undefined, 'https://example.com/'), false);
	assert.equal(mod.matchesAny([], 'https://example.com/'), false);
	assert.equal(
		mod.matchesAny(
			['https://other.test/*', 'https://example.com/*'],
			'https://example.com/x',
		),
		true,
	);

	assert.equal(
		mod.hostPermitted(new Set(['storage', 'tabs']), 'https://example.com/'),
		false,
	);
	assert.equal(
		mod.hostPermitted(
			new Set(['storage', '<all_urls>']),
			'https://example.com/',
		),
		true,
	);
	assert.equal(
		mod.hostPermitted(new Set(['https://example.com/*']), 'not-a-url'),
		false,
	);
});
