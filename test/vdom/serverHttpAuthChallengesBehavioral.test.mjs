import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeRes(status, wwwAuth) {
	const headers = new Headers();
	if (wwwAuth !== undefined) headers.set('www-authenticate', wwwAuth);
	return { status, headers, body: null };
}

test('requestIdentity decodes credentials, allows scheme upgrade, and rejects mismatches', async () => {
	const { requestIdentity } = await loadModule();
	const target = new URL('https://example.test/api/data?a=1');

	assert.equal(requestIdentity(null, target), null);
	assert.deepEqual(requestIdentity('alice:p%3Aw', target), {
		user: 'alice',
		password: 'p:w',
	});
	assert.deepEqual(requestIdentity('solo', target), {
		user: 'solo',
		password: '',
	});
	// Scheme upgrade (http -> https) preserves credentials.
	assert.deepEqual(
		requestIdentity('alice:pw http://example.test/api/data?a=1', target),
		{ user: 'alice', password: 'pw' },
	);
	// Host, path, search mismatch or malformed URL return null.
	assert.equal(
		requestIdentity('alice:pw https://other.test/api/data?a=1', target),
		null,
	);
	assert.equal(
		requestIdentity('alice:pw https://example.test/other?a=1', target),
		null,
	);
	assert.equal(
		requestIdentity('alice:pw https://example.test/api/data?a=2', target),
		null,
	);
	assert.equal(requestIdentity('alice:pw not-a-url', target), null);
});

test('authenticate handles Basic, Digest with quoted comma realm, missing nonce, and Bearer', async () => {
	const { authenticate, authorizationAhead, refused, forgetAuthorizations } =
		await loadModule();
	forgetAuthorizations();
	const url = new URL('https://auth.test/secret');
	const id = { user: 'alice', password: 'pw' };

	// Unknown Bearer scheme is ignored (no retry).
	let calls = 0;
	const bearerRes = await authenticate(
		makeRes(401, 'Bearer realm="api"'),
		url,
		'GET',
		null,
		id,
		async () => {
			calls++;
			return makeRes(200);
		},
	);
	assert.equal(bearerRes.status, 401);
	assert.equal(calls, 0);

	// Basic challenge retries with Base64 credentials and remembers entry.
	const basicSent = [];
	const basicRes = await authenticate(
		makeRes(401, 'Basic realm="box"'),
		url,
		'GET',
		null,
		id,
		async (auth) => {
			basicSent.push(auth);
			return makeRes(200);
		},
	);
	assert.equal(basicRes.status, 200);
	assert.deepEqual(basicSent, ['Basic YWxpY2U6cHc=']);
	assert.ok(authorizationAhead(url, 'GET'));
	refused(makeRes(401, 'Basic realm="box"'), url);
	assert.equal(authorizationAhead(url, 'GET'), null);

	// Digest missing nonce is ignored; Digest with quoted comma realm beats Basic.
	let digestNoNonceCalls = 0;
	await authenticate(
		makeRes(401, 'Digest realm="r", qop="auth"'),
		url,
		'GET',
		null,
		id,
		async () => {
			digestNoNonceCalls++;
			return makeRes(200);
		},
	);
	assert.equal(digestNoNonceCalls, 0);

	const digestSent = [];
	const digestRes = await authenticate(
		makeRes(
			401,
			'Basic realm="b", Digest realm="a, b", nonce="abc123", algorithm=MD5',
		),
		url,
		'GET',
		null,
		id,
		async (auth) => {
			digestSent.push(auth);
			return makeRes(200);
		},
	);
	assert.equal(digestRes.status, 200);
	assert.equal(digestSent.length, 1);
	assert.match(digestSent[0], /^Digest /);
	assert.match(digestSent[0], /realm="a, b"/);
	assert.match(digestSent[0], /nonce="abc123"/);
	forgetAuthorizations();
});
