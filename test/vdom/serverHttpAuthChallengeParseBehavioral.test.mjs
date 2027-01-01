import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHttpAuth() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					requestIdentity,
					authorizationAhead,
					authenticate,
					refused,
					forgetAuthorizations,
				} from './src/server/httpAuth.ts';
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

test('requestIdentity decodes credentials, allows http->https upgrade, and rejects mismatched targets', async () => {
	const { requestIdentity } = await loadHttpAuth();

	const url = new URL('https://example.com/private/doc?x=1');
	assert.equal(requestIdentity(null, url), null);
	assert.deepEqual(
		requestIdentity(
			'alice%40ex:s%3Aecret https://example.com/private/doc?x=1',
			url,
		),
		{ user: 'alice@ex', password: 's:ecret' },
	);
	// Scheme upgrade keeps credentials
	assert.deepEqual(
		requestIdentity('bob:pw http://example.com/private/doc?x=1', url),
		{ user: 'bob', password: 'pw' },
	);
	// User without password
	assert.deepEqual(requestIdentity('solo', url), {
		user: 'solo',
		password: '',
	});
	// Mismatched host, path, search, or malformed target URL rejected
	assert.equal(
		requestIdentity('a:b https://other.com/private/doc?x=1', url),
		null,
	);
	assert.equal(requestIdentity('a:b https://example.com/other?x=1', url), null);
	assert.equal(
		requestIdentity('a:b https://example.com/private/doc?x=2', url),
		null,
	);
	assert.equal(requestIdentity('a:b not-a-url', url), null);
});

test('authenticate answers Basic and Digest challenges, caches ahead auth, and clears on refused/forget', async () => {
	const { authenticate, authorizationAhead, refused, forgetAuthorizations } =
		await loadHttpAuth();

	forgetAuthorizations();
	const url = new URL('https://auth.example/app/index.html');
	const sibling = new URL('https://auth.example/app/data.json');
	assert.equal(authorizationAhead(url, 'GET'), null);

	// Basic challenge flow + ahead caching + refused eviction
	const seenAuth = [];
	const initialBasic = {
		status: 401,
		headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
	};
	const basicRes = await authenticate(
		initialBasic,
		url,
		'GET',
		null,
		{ user: 'alice', password: 'secret' },
		async (auth) => {
			seenAuth.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(basicRes.status, 200);
	assert.equal(seenAuth.length, 1);
	assert.equal(seenAuth[0], 'Basic ' + btoa('alice:secret'));

	const ahead = authorizationAhead(sibling, 'GET');
	assert.ok(ahead);
	assert.equal(ahead.scheme, 'basic');
	assert.equal(ahead.authorization, 'Basic ' + btoa('alice:secret'));

	// Refused 401 drops cached authorization
	refused(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		sibling,
	);
	assert.equal(authorizationAhead(sibling, 'GET'), null);

	// Digest challenge is preferred over Basic when both are offered
	const digestUrl = new URL('https://digest.example/sec/page');
	const digestSeen = [];
	const initialDigest = {
		status: 401,
		headers: new Headers({
			'www-authenticate':
				'Basic realm="R", Digest realm="R", nonce="n1", algorithm=SHA-256, qop="auth"',
		}),
	};
	const digestRes = await authenticate(
		initialDigest,
		digestUrl,
		'GET',
		null,
		{ user: 'u', password: 'p' },
		async (auth) => {
			digestSeen.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(digestRes.status, 200);
	assert.match(digestSeen[0] ?? '', /^Digest /);
	assert.match(digestSeen[0] ?? '', /algorithm=SHA-256/);
	assert.match(digestSeen[0] ?? '', /nonce="n1"/);

	forgetAuthorizations((host) => host === 'digest.example');
	assert.equal(authorizationAhead(digestUrl, 'GET'), null);
});
