import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCspSources() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					sourceMatches,
					sourcesMatch,
					ancestorAllowed,
					hopRefusals,
				} from './src/cspSources.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('sourceMatches enforces scheme upgrades, self WebSocket rules, and wildcard host/port/path edges', async () => {
	const { sourceMatches } = await loadCspSources();
	const httpSelf = new URL('http://app.example.com/page');
	const httpsSelf = new URL('https://app.example.com/page');
	const opaqueSelf = new URL('data:text/html,hi');

	// 'self' WebSocket rules (http allows ws/wss, https allows only wss)
	assert.equal(
		sourceMatches("'self'", new URL('ws://app.example.com/sock'), httpSelf),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('wss://app.example.com/sock'), httpSelf),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('wss://app.example.com/sock'), httpsSelf),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('ws://app.example.com/sock'), httpsSelf),
		false,
	);
	assert.equal(
		sourceMatches("'self'", new URL('https://app.example.com/'), opaqueSelf),
		false,
	);

	// Scheme-only sources: http upgrades to https/ws/wss per CSP3, ws upgrades to wss
	assert.equal(
		sourceMatches('http:', new URL('https://other.example/x'), httpSelf),
		true,
	);
	assert.equal(
		sourceMatches('http:', new URL('ws://other.example/x'), httpSelf),
		true,
	);
	assert.equal(
		sourceMatches('ws:', new URL('wss://other.example/x'), httpSelf),
		true,
	);
	assert.equal(
		sourceMatches('https:', new URL('http://other.example/x'), httpsSelf),
		false,
	);

	// Wildcard '*' allows network schemes and non-local self scheme, blocks data:/blob:
	assert.equal(
		sourceMatches('*', new URL('https://any.example/a'), httpsSelf),
		true,
	);
	assert.equal(
		sourceMatches('*', new URL('wss://any.example/a'), httpsSelf),
		true,
	);
	assert.equal(
		sourceMatches('*', new URL('data:text/plain,x'), httpsSelf),
		false,
	);
	assert.equal(
		sourceMatches('*', new URL('blob:https://app.example.com/1'), httpsSelf),
		false,
	);

	// Non-URL keywords match nothing
	assert.equal(
		sourceMatches(
			"'nonce-abc123'",
			new URL('https://app.example.com/'),
			httpsSelf,
		),
		false,
	);
	assert.equal(
		sourceMatches(
			"'unsafe-inline'",
			new URL('https://app.example.com/'),
			httpsSelf,
		),
		false,
	);

	// Host/port/path matching including port 80 -> 443 upgrade and redirect path skip
	assert.equal(
		sourceMatches(
			'http://*.example.com:80/api/',
			new URL('https://sub.example.com:443/api/v1'),
			httpSelf,
		),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example.com:*/assets/app.js',
			new URL('https://cdn.example.com:8443/assets/app.js'),
			httpsSelf,
		),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example.com/assets/app.js',
			new URL('https://cdn.example.com/assets/app%2Ejs'),
			httpsSelf,
		),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.example.com/assets/app.js',
			new URL('https://cdn.example.com/other.js'),
			httpsSelf,
			true,
		),
		true,
	);
});

test('sourcesMatch, ancestorAllowed, and hopRefusals handle extension bypass and opaque origins', async () => {
	const { sourcesMatch, ancestorAllowed, hopRefusals } = await loadCspSources();
	const self = new URL('https://app.example.com/');
	const extId = 'abcdefghijklmnopabcdefghijklmnop';

	// Extension resources bypass CSP even under 'none'
	assert.equal(
		sourcesMatch(
			["'none'"],
			new URL(`chrome-extension://${extId}/script.js`),
			self,
		),
		true,
	);
	assert.equal(
		sourcesMatch(
			["'none'"],
			new URL(`https://${extId}.invalid/script.js`),
			self,
		),
		true,
	);
	assert.equal(
		sourcesMatch(["'none'"], new URL('https://evil.example/a.js'), self),
		false,
	);

	// ancestorAllowed rejects opaque "null" origin and checks valid origins
	assert.equal(ancestorAllowed(['*'], 'null', self), false);
	assert.equal(
		ancestorAllowed(
			['https://*.example.com'],
			'https://host.example.com',
			self,
		),
		true,
	);
	assert.equal(
		ancestorAllowed(['https://*.example.com'], 'https://other.org', self),
		false,
	);

	// hopRefusals filters by directive and ignores path after redirect
	const policies = [
		['script-src', ['https://cdn.example.com/a.js'], true, self.href],
		['img-src', ["'none'"], true, self.href],
	];
	assert.deepEqual(
		hopRefusals(
			policies,
			'script-src',
			new URL('https://cdn.example.com/b.js'),
		),
		[],
	);
	assert.equal(
		hopRefusals(policies, 'script-src', new URL('https://evil.example/b.js'))
			.length,
		1,
	);
});
