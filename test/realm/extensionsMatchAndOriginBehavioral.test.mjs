import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('extensions/match evaluates patterns, globs, scriptMatches, and hostPermitted', () => {
	const {
		hostPermitted,
		matchesGlobs,
		matchesPattern,
		patternToRegExp,
		scriptMatches,
	} = loadTs('src/extensions/match.ts');

	assert.ok(patternToRegExp('<all_urls>'));
	assert.equal(patternToRegExp('https://a.*.example.com/*'), null);
	assert.equal(patternToRegExp('http:///path'), null);
	assert.ok(patternToRegExp('file:///tmp/*'));

	assert.equal(
		matchesPattern(
			'*://*.example.com/app/*',
			'https://sub.example.com/app/1#frag',
		),
		true,
	);
	assert.equal(
		matchesPattern('*://*.example.com/app/*', 'https://example.com/app/1'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'http://example.com/a'),
		false,
	);
	assert.equal(
		matchesGlobs(
			['https://example.com/a?b/*'],
			['*/secret'],
			'https://example.com/axb/ok',
		),
		true,
	);
	assert.equal(
		matchesGlobs(
			['https://example.com/*'],
			['*/secret'],
			'https://example.com/secret',
		),
		false,
	);

	assert.equal(
		scriptMatches(
			{
				matches: ['https://example.com/*'],
				exclude_matches: ['https://example.com/admin/*'],
			},
			'https://example.com/home',
		),
		true,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['https://example.com/*'],
				exclude_matches: ['https://example.com/admin/*'],
			},
			'https://example.com/admin/settings',
		),
		false,
	);
	assert.equal(hostPermitted(['https://a.test/*'], 'https://a.test/p'), true);
	assert.equal(hostPermitted(['https://a.test/*'], 'https://b.test/p'), false);
});

test('extensions/origin maps chrome-extension and emulated .invalid origins and cleans paths', () => {
	const {
		chromeExtensionURL,
		cleanPath,
		displayExtensionOrigin,
		displayExtensionURL,
		extensionOfHost,
		extensionOfURL,
		extensionOrigin,
		extensionURL,
		resolveExtensionURL,
	} = loadTs('src/extensions/origin.ts');

	const id = 'abcdefghijklmnopabcdefghijklmnop';
	const invalidHost = `${id}.invalid`;
	const invalidOrigin = `https://${invalidHost}`;
	const invalidUrl = `${invalidOrigin}/popup.html?x=1`;

	assert.equal(extensionOrigin(id), invalidOrigin);
	assert.equal(extensionURL(id, '/popup.html'), `${invalidOrigin}/popup.html`);
	assert.equal(extensionOfHost(invalidHost), id);
	assert.equal(extensionOfHost('bad.invalid'), null);

	assert.equal(extensionOfURL(`chrome-extension://${id}/bg.js`), id);
	assert.equal(extensionOfURL(invalidUrl), id);
	assert.equal(extensionOfURL(`${invalidOrigin}:8443/bg.js`), null);
	assert.equal(extensionOfURL('https://example.test/bg.js'), null);

	assert.equal(
		resolveExtensionURL(`chrome-extension://${id}/a.js`),
		`${invalidOrigin}/a.js`,
	);
	assert.equal(
		displayExtensionURL(invalidUrl),
		`chrome-extension://${id}/popup.html?x=1`,
	);
	assert.equal(
		displayExtensionURL(`${invalidOrigin}/a%20b`),
		`chrome-extension://${id}/a%20b`,
	);
	assert.equal(
		displayExtensionOrigin(invalidOrigin),
		`chrome-extension://${id}`,
	);
	assert.equal(
		chromeExtensionURL(id, '/a/../b.js?q=1#h'),
		`chrome-extension://${id}/b.js?q=1#h`,
	);
	assert.equal(cleanPath('/../../a/./b/c?x=1#y'), 'a/b/c');
});
