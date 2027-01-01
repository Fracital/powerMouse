import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCspSources() {
	const entry = path.resolve('src/cspSources.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('sourceMatches covers wildcard, self WebSocket upgrade, schemes, hosts, ports, and paths', async () => {
	const { sourceMatches } = await loadCspSources();
	const selfHttp = new URL('http://app.test/page');
	const selfHttps = new URL('https://app.test/page');

	// '*' matches network URLs, not local schemes
	assert.equal(
		sourceMatches('*', new URL('https://cdn.test/a.js'), selfHttps),
		true,
	);
	assert.equal(
		sourceMatches('*', new URL('data:text/plain,hi'), selfHttps),
		false,
	);
	assert.equal(
		sourceMatches('*', new URL('blob:https://app.test/uuid'), selfHttps),
		false,
	);

	// 'self' WebSocket upgrades
	assert.equal(
		sourceMatches("'self'", new URL('wss://app.test/ws'), selfHttp),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('ws://app.test/ws'), selfHttp),
		true,
	);
	assert.equal(
		sourceMatches("'self'", new URL('ws://app.test/ws'), selfHttps),
		false,
	);
	assert.equal(
		sourceMatches("'self'", new URL('https://app.test/a'), new URL('data:,')),
		false,
	);

	// Keywords match nothing
	assert.equal(
		sourceMatches("'unsafe-inline'", new URL('https://app.test/a'), selfHttps),
		false,
	);
	assert.equal(
		sourceMatches("'nonce-abc'", new URL('https://app.test/a'), selfHttps),
		false,
	);

	// Scheme sources upgrade to secure form only within family
	assert.equal(
		sourceMatches('http:', new URL('https://other.test/a'), selfHttp),
		true,
	);
	assert.equal(
		sourceMatches('ws:', new URL('wss://other.test/ws'), selfHttp),
		true,
	);
	assert.equal(
		sourceMatches('http:', new URL('ws://other.test/ws'), selfHttp),
		false,
	);

	// Host wildcard, port wildcard, and redirected path bypass
	assert.equal(
		sourceMatches('*.cdn.test', new URL('https://a.cdn.test/x'), selfHttps),
		true,
	);
	assert.equal(
		sourceMatches('*.cdn.test', new URL('https://cdn.test/x'), selfHttps),
		false,
	);
	assert.equal(
		sourceMatches('cdn.test:*', new URL('https://cdn.test:8443/x'), selfHttps),
		true,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.test/assets/',
			new URL('https://cdn.test/other'),
			selfHttps,
			false,
		),
		false,
	);
	assert.equal(
		sourceMatches(
			'https://cdn.test/assets/',
			new URL('https://cdn.test/other'),
			selfHttps,
			true,
		),
		true,
	);
});

test('ancestorAllowed and hopRefusals enforce opaque origin and directive filtering', async () => {
	const { ancestorAllowed, hopRefusals } = await loadCspSources();
	const self = new URL('https://frame.test/embed');

	assert.equal(
		ancestorAllowed(["'self'", 'https://parent.test'], 'null', self),
		false,
	);
	assert.equal(
		ancestorAllowed(['https://parent.test'], 'https://parent.test', self),
		true,
	);
	assert.equal(
		ancestorAllowed(['https://parent.test'], 'https://evil.test', self),
		false,
	);

	const policies = [
		['script-src', ['https://allowed.test/js/'], true, 'https://app.test/'],
		['img-src', ['https://images.test'], true, 'https://app.test/'],
	];
	// Allowed after redirect because hopRefusals sets redirected=true
	assert.equal(
		hopRefusals(policies, 'script-src', new URL('https://allowed.test/other'))
			.length,
		0,
	);
	// Blocked by script-src, ignores img-src
	const refused = hopRefusals(
		policies,
		'script-src',
		new URL('https://blocked.test/x.js'),
	);
	assert.equal(refused.length, 1);
	assert.equal(refused[0][0], 'script-src');
});
