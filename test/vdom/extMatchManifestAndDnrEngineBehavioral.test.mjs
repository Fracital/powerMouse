import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const matchMod = await loadTsModule('src/extensions/match.ts');
const manifestMod = await loadTsModule('src/extensions/manifest.ts');
const engineMod = await loadTsModule('src/extensions/dnr/engine.ts');

test('extensions match handles patterns, wildcards, globs, and scriptMatches', () => {
	assert.ok(matchMod.patternToRegExp('<all_urls>') instanceof RegExp);
	assert.equal(matchMod.patternToRegExp('ftp://bad.*.example.com/*'), null);
	assert.equal(matchMod.patternToRegExp('chrome://settings/*'), null);

	assert.equal(
		matchMod.matchesPattern('<all_urls>', 'https://example.com/a'),
		true,
	);
	assert.equal(
		matchMod.matchesPattern('<all_urls>', 'chrome://extensions/'),
		false,
	);
	assert.equal(
		matchMod.matchesPattern('https://*.example.com/*', 'https://example.com/'),
		true,
	);
	assert.equal(
		matchMod.matchesPattern(
			'https://*.example.com/*',
			'https://a.b.example.com/path',
		),
		true,
	);
	assert.equal(
		matchMod.matchesPattern(
			'https://*.example.com/*',
			'https://notexample.com/',
		),
		false,
	);
	assert.equal(
		matchMod.matchesPattern('https://example.com/app/*', 'not-a-url'),
		false,
	);

	assert.equal(matchMod.matchesAny(undefined, 'https://example.com/'), false);
	assert.equal(
		matchMod.matchesAny(
			['https://a.test/*', 'https://b.test/*'],
			'https://b.test/page',
		),
		true,
	);

	assert.equal(
		matchMod.matchesGlobs(
			['*://example.com/docs/*'],
			['*private*'],
			'https://example.com/docs/intro.html',
		),
		true,
	);
	assert.equal(
		matchMod.matchesGlobs(
			['*://example.com/docs/*'],
			['*private*'],
			'https://example.com/docs/private.html',
		),
		false,
	);

	assert.equal(
		matchMod.scriptMatches(
			{
				matches: ['https://example.com/*'],
				exclude_matches: ['https://example.com/admin/*'],
				include_globs: ['*://example.com/app/*'],
			},
			'https://example.com/app/home',
		),
		true,
	);
	assert.equal(
		matchMod.scriptMatches(
			{
				matches: ['https://example.com/*'],
				exclude_matches: ['https://example.com/admin/*'],
			},
			'https://example.com/admin/panel',
		),
		false,
	);

	assert.equal(
		matchMod.hostPermitted(
			new Set(['https://example.com/*']),
			'https://example.com/x',
		),
		true,
	);
	assert.equal(
		matchMod.hostPermitted(
			new Set(['https://example.com/*']),
			'https://other.com/x',
		),
		false,
	);
});

test('extensions manifest parses loose JSON, normalizes messages, and localizes safely', () => {
	const parsed = manifestMod.parseLooseJson(
		'\uFEFF// comment\n{"name": "Demo", /* block */ "version": "1.0",}',
	);
	assert.deepEqual(parsed, { name: 'Demo', version: '1.0' });

	const manifest = manifestMod.parseManifest(
		'{"manifest_version": 3, "name": "Demo", "version": "1.0"}',
	);
	assert.equal(manifest.name, 'Demo');
	assert.equal(manifest.manifest_version, 3);

	const msgs = manifestMod.normalizeMessages({
		Greeting: {
			message: 'Hello $USER$ ($1) $$',
			placeholders: { user: { content: '$2' } },
		},
	});
	const rendered = manifestMod.getMessage(
		[msgs],
		'greeting',
		['one', 'Alice'],
		{ '@@extension_id': 'ext123' },
	);
	assert.equal(rendered, 'Hello Alice (one) $');
	// prototype property lookup is ignored safely
	assert.equal(manifestMod.getMessage([msgs], 'toString', [], {}), '');
	assert.equal(
		manifestMod.getMessage([msgs], '@@extension_id', [], {
			'@@extension_id': 'ext123',
		}),
		'ext123',
	);

	assert.equal(
		manifestMod.localize('__MSG_greeting__', [msgs], {
			'@@extension_id': 'ext123',
		}),
		'Hello  () $',
	);

	assert.equal(
		manifestMod.pickIcon({ 16: 'a.png', 48: 'b.png', 128: 'c.png' }, 32),
		'b.png',
	);
	assert.equal(manifestMod.pickIcon(undefined, 32), null);
});

test('DnrEngine initializes cleanly and exposes stage constants and maps', () => {
	const engine = new engineMod.DnrEngine({ now: () => 1_700_000_000_000 });
	assert.ok(engine.tracker);
	assert.ok(engine.installWarnings instanceof Map);
	assert.ok(engine.runtimeWarnings instanceof Map);
	assert.equal(typeof engineMod.STAGE_BEFORE_REQUEST, 'number');
	assert.equal(typeof engineMod.STAGE_HEADERS_RECEIVED, 'number');
});
