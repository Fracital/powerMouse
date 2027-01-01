import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/httpAuth.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('httpAuth authenticate parses Negotiate token68, Digest, Basic, and escaped realms', async () => {
	const { authenticate, forgetAuthorizations } = await loadModule();
	forgetAuthorizations();
	const url = new URL('https://example.com/private/data');

	const seen = [];
	const initial = {
		status: 401,
		headers: new Headers({
			'www-authenticate':
				'Negotiate TlRMTVNTUAABAAAAB4IIogAAAAAAAAAAAAAAAAAAAAAGAbEdAAAADw==, Digest realm="a \\"quoted\\" \\\\ realm", nonce="n1", qop=auth, algorithm=SHA-256, Basic realm="fallback"',
		}),
	};
	const res = await authenticate(
		initial,
		url,
		'GET',
		null,
		{ user: 'alice', password: 'secret' },
		async (auth) => {
			seen.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(res.status, 200);
	assert.equal(seen.length, 1);
	assert.match(seen[0], /^Digest /);
	assert.ok(seen[0].includes('realm="a \\"quoted\\" \\\\ realm"'));
	assert.ok(seen[0].includes('algorithm=SHA-256'));
	assert.ok(seen[0].includes('qop=auth'));

	// Token68 followed by Basic fallback still selects Basic.
	forgetAuthorizations();
	const seenBasic = [];
	const resBasic = await authenticate(
		{
			status: 401,
			headers: new Headers({
				'www-authenticate': 'Negotiate Y2xpZW50==, Basic realm="Unclosed\\',
			}),
		},
		url,
		'GET',
		null,
		{ user: 'bob', password: 'pw' },
		async (auth) => {
			seenBasic.push(auth);
			return { status: 200, headers: new Headers() };
		},
	);
	assert.equal(resBasic.status, 200);
	assert.deepEqual(seenBasic, [`Basic ${btoa('bob:pw')}`]);
	forgetAuthorizations();
});
