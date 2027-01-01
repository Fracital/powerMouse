import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('httpsOnly: remembers upgrades, strips hash, renders interstitial, and consumes one-time offer token', async () => {
	const mod = await loadBundle(`export * from './src/server/httpsOnly.ts';`);

	mod.rememberHttpsOnlyUpgrade(
		'https://insecure.example/login#frag',
		'http://insecure.example/login',
	);
	assert.equal(
		mod.httpsOnlyUpgradeOf('https://insecure.example/login#other'),
		'http://insecure.example/login',
	);
	assert.equal(mod.httpsOnlyUpgradeOf('https://other.example/'), null);

	const res = mod.httpsOnlyPage(
		'http://insecure.example/a<b>c',
		'/stomp/k/html/http://insecure.example/',
		'/stomp/k/https-only',
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('cache-control'), 'no-store');
	const html = await res.text();
	assert.match(html, /Connection is not secure/);
	assert.match(html, /id="proceed-button"/);
	assert.match(html, /id="primary-button"/);

	// extract the generated 32-hex offer token and confirm single-use consumption
	const match = /body:\s*"([0-9a-f]{32})"/.exec(html);
	assert.ok(match, 'expected offer token in interstitial script');
	assert.equal(mod.takeHttpsOnlyOffer(match[1]), 'insecure.example');
	assert.equal(mod.takeHttpsOnlyOffer(match[1]), null);
});

test('httpAuth: requestIdentity scheme rules, Basic and Digest auth cache, stale nonce, refused, and forget', async () => {
	const mod = await loadBundle(`export * from './src/server/httpAuth.ts';`);
	const target = new URL('https://api.example/private/data');

	// requestIdentity accepts exact URL and http->https upgrade, rejects other hosts/paths
	assert.deepEqual(
		mod.requestIdentity(
			'alice%20a:s%3Aecret http://api.example/private/data',
			target,
		),
		{ user: 'alice a', password: 's:ecret' },
	);
	assert.equal(
		mod.requestIdentity('alice:pw https://evil.example/private/data', target),
		null,
	);
	assert.equal(
		mod.requestIdentity('alice:pw https://api.example/other', target),
		null,
	);

	// Basic challenge succeeds, is remembered for /private/, and sent ahead
	const authSent = [];
	const basicRes = await mod.authenticate(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		target,
		'GET',
		null,
		{ user: 'alice', password: 'pw' },
		async (auth) => {
			authSent.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(basicRes.status, 200);
	assert.equal(authSent[0], `Basic ${btoa('alice:pw')}`);

	const ahead = mod.authorizationAhead(
		new URL('https://api.example/private/sub/item'),
		'GET',
	);
	assert.equal(ahead?.authorization, `Basic ${btoa('alice:pw')}`);
	assert.equal(ahead?.ahead, true);

	// Digest challenge is preferred over Basic and handles stale=true
	const digestTarget = new URL('https://dig.example/sec/item');
	let calls = 0;
	const digRes = await mod.authenticate(
		{
			status: 401,
			headers: new Headers(),
			rawHeaders: [
				['WWW-Authenticate', 'Basic realm="B"'],
				[
					'www-authenticate',
					'Digest realm="D", nonce="n1", algorithm=SHA-256, qop="auth"',
				],
			],
		},
		digestTarget,
		'GET',
		null,
		{ user: 'bob', password: 'secret' },
		async (auth) => {
			calls++;
			if (calls === 1) {
				assert.match(auth, /^Digest username="bob", realm="D", nonce="n1"/);
				return {
					status: 401,
					headers: new Headers({
						'www-authenticate':
							'Digest realm="D", nonce="n2", algorithm=SHA-256, qop="auth", stale=true',
					}),
				};
			}
			assert.match(auth, /^Digest username="bob", realm="D", nonce="n2"/);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(digRes.status, 200);
	assert.equal(calls, 2);

	// refused clears matching realm; forgetAuthorizations clears matching host
	mod.refused(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		target,
	);
	assert.equal(mod.authorizationAhead(target, 'GET'), null);
	assert.ok(mod.authorizationAhead(digestTarget, 'GET') !== null);
	mod.forgetAuthorizations((host) => host === 'dig.example');
	assert.equal(mod.authorizationAhead(digestTarget, 'GET'), null);
});
