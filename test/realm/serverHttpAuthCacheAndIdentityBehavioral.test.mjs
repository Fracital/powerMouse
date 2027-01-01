import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHttpAuth() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/httpAuth.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('requestIdentity matches exact URL, http->https upgrade, and rejects mismatched targets', async () => {
	const { requestIdentity } = await loadHttpAuth();

	const httpsUrl = new URL('https://example.test/app/data?k=1');
	assert.deepEqual(
		requestIdentity(
			'alice:s3cr%20et https://example.test/app/data?k=1',
			httpsUrl,
		),
		{ user: 'alice', password: 's3cr et' },
	);
	assert.deepEqual(
		requestIdentity('alice:pw http://example.test/app/data?k=1', httpsUrl),
		{ user: 'alice', password: 'pw' },
	);
	assert.equal(
		requestIdentity('alice:pw https://other.test/app/data?k=1', httpsUrl),
		null,
	);
	assert.equal(
		requestIdentity('alice:pw https://example.test/app/other?k=1', httpsUrl),
		null,
	);
	assert.equal(requestIdentity('alice:pw not-a-url', httpsUrl), null);
});

test('authenticate caches Basic header and Digest HA1 for authorizationAhead', async () => {
	const { authenticate, authorizationAhead, forgetAuthorizations } =
		await loadHttpAuth();

	const basicUrl = new URL('https://basic.example/dir/file');
	let calls = 0;
	const resBasic = await authenticate(
		{
			status: 401,
			headers: new Headers({ 'www-authenticate': 'Basic realm="Area"' }),
		},
		basicUrl,
		'GET',
		null,
		{ user: 'bob', password: 'pw' },
		async (auth) => {
			calls++;
			assert.equal(auth, `Basic ${btoa('bob:pw')}`);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(resBasic.status, 200);
	assert.equal(calls, 1);

	const ahead1 = authorizationAhead(
		new URL('https://basic.example/dir/next'),
		'GET',
	);
	const ahead2 = authorizationAhead(
		new URL('https://basic.example/dir/sub/item'),
		'GET',
	);
	assert.equal(ahead1?.authorization, `Basic ${btoa('bob:pw')}`);
	assert.equal(ahead2?.authorization, ahead1?.authorization);

	const digestUrl = new URL('https://digest.example/sec/item');
	const resDigest = await authenticate(
		{
			status: 401,
			headers: new Headers({
				'www-authenticate':
					'Digest realm="Sec", nonce="n1", qop="auth", algorithm=SHA-256',
			}),
		},
		digestUrl,
		'GET',
		null,
		{ user: 'carol', password: 'secret' },
		async (auth) => {
			assert.match(auth, /^Digest /);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(resDigest.status, 200);

	const d1 = authorizationAhead(new URL('https://digest.example/sec/a'), 'GET');
	const d2 = authorizationAhead(new URL('https://digest.example/sec/b'), 'GET');
	assert.match(d1?.authorization ?? '', /nc=00000002/);
	assert.match(d2?.authorization ?? '', /nc=00000003/);

	forgetAuthorizations((host) => host === 'basic.example');
	assert.equal(
		authorizationAhead(new URL('https://basic.example/dir/next'), 'GET'),
		null,
	);
	forgetAuthorizations((host) => host === 'digest.example');
	assert.equal(
		authorizationAhead(new URL('https://digest.example/sec/a'), 'GET'),
		null,
	);
});
