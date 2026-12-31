import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const VAULT_UI_SRC = readFileSync(
	path.resolve('demo/public/pm/vault-ui.js'),
	'utf8',
);

function loadVaultUiHelpers(config = {}) {
	const windowObj = {
		STOMP_CONFIG: config,
		addEventListener() {},
	};
	const sandbox = {
		window: windowObj,
		document: {
			readyState: 'loading',
			addEventListener() {},
			getElementById: () => null,
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: (tag) => ({
				tagName: tag.toUpperCase(),
				className: '',
				textContent: '',
				style: {},
				setAttribute() {},
				append() {},
				appendChild() {},
				addEventListener() {},
			}),
		},
		URL,
		TextEncoder,
		btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
		crypto: webcrypto,
		console,
		fetch: async () => {
			throw new Error('unexpected fetch');
		},
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		WeakMap,
		Map,
		Set,
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(VAULT_UI_SRC, sandbox, {
		filename: 'demo/public/pm/vault-ui.js',
	});
	return sandbox;
}

test('demo/public/pm/vault-ui.js config, URL, escaping, initials, and PKCE helpers behave accurately', async () => {
	const s = loadVaultUiHelpers({ authUrl: '  https://auth.example///  ' });

	assert.equal(s.vaultDefaultServerUrl(), '/vault');
	assert.equal(s.acctBaseUrl(), 'https://auth.example');

	const s2 = loadVaultUiHelpers({
		vaultUrl: 'https://vault.example',
		authUrl: 'https://auth.example',
	});
	assert.equal(s2.vaultDefaultServerUrl(), 'https://vault.example');

	// acctBase64url strips padding and replaces + and / with - and _.
	assert.equal(s.acctBase64url(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
	assert.equal(s.acctBase64url(new Uint8Array([1])), 'AQ');

	// acctPkcePair returns a base64url verifier and its S256 challenge.
	const { verifier, challenge } = await s.acctPkcePair();
	assert.equal(verifier.length, 43);
	const expectedChallenge = createHash('sha256')
		.update(verifier)
		.digest('base64url');
	assert.equal(challenge, expectedChallenge);

	// hostFromUrl handles valid URLs, scheme-prefixed malformed URLs, and empty values.
	assert.equal(
		s.hostFromUrl('https://sub.example.com:8443/path?a=1'),
		'sub.example.com',
	);
	assert.equal(s.hostFromUrl('https://bad host/page'), 'bad host');
	assert.equal(s.hostFromUrl(''), '');

	// initialsOf trims and uppercases first char with fallback.
	assert.equal(s.initialsOf('  alice '), 'A');
	assert.equal(s.initialsOf('   '), 'S');
	assert.equal(s.initialsOf('', 'X'), 'X');

	// vaultEscapeHtml escapes &, <, >, and ".
	assert.equal(
		s.vaultEscapeHtml('<a href="x&y">hi</a>'),
		'&lt;a href=&quot;x&amp;y&quot;&gt;hi&lt;/a&gt;',
	);
	assert.equal(s.vaultEscapeHtml(null), '');
	assert.equal(s.vaultEscapeHtml(undefined), '');

	// vaultSvg emits sized SVG element.
	const svg = s.vaultSvg('lock', 18);
	assert.ok(svg.includes('width="18" height="18"'));
	assert.ok(svg.includes('<rect'));
	assert.ok(s.vaultSvg('unknown').includes('viewBox="0 0 24 24"'));
});
