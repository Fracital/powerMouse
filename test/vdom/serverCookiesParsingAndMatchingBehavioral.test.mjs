import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					isIP,
					domainMatches,
					defaultPath,
					pathMatches,
					cookieMatches,
					parseCookie,
				} from './src/server/Cookies.ts';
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

const psl = (host) => (host === 'com' || host.endsWith('.com') ? 'com' : null);

test('isIP, domainMatches, defaultPath, and pathMatches follow RFC 6265bis rules', async () => {
	const { isIP, domainMatches, defaultPath, pathMatches } = await loadModule();

	assert.equal(isIP('127.0.0.1'), true);
	assert.equal(isIP('[::1]'), true);
	assert.equal(isIP('example.com'), false);

	assert.equal(domainMatches('sub.example.com', 'example.com'), true);
	assert.equal(domainMatches('example.com', 'example.com'), true);
	assert.equal(domainMatches('notexample.com', 'example.com'), false);
	assert.equal(domainMatches('127.0.0.1', '127.0.0.1'), true);

	assert.equal(defaultPath('/a/b/c'), '/a/b');
	assert.equal(defaultPath('/only'), '/');
	assert.equal(defaultPath('relative'), '/');

	assert.equal(pathMatches('/a/b/c', '/a/b'), true);
	assert.equal(pathMatches('/a/b', '/a/b'), true);
	assert.equal(pathMatches('/a/bc', '/a/b'), false);
	assert.equal(pathMatches('/a/b', '/'), true);
});

test('parseCookie and cookieMatches handle simple, full, Max-Age precedence, and public suffix rejection', async () => {
	const { parseCookie, cookieMatches } = await loadModule();
	const now = 1_700_000_000_000;
	const url = new URL('https://app.example.com/dir/page');

	const simple = parseCookie('sid=abc', url, psl, { source: 'http', now });
	assert.ok(simple);
	assert.equal(simple.name, 'sid');
	assert.equal(simple.value, 'abc');
	assert.equal(simple.hostOnly, true);
	assert.equal(simple.path, '/dir');
	assert.equal(simple.sameSite, 'lax');
	assert.equal(cookieMatches(simple, url, now), true);
	assert.equal(
		cookieMatches(simple, new URL('https://other.example.com/dir/page'), now),
		false,
	);

	const full = parseCookie(
		'tok=xyz; Domain=.example.com; Path=/; Expires=Wed, 01 Jan 2020 00:00:00 GMT; Max-Age=60; Secure; HttpOnly; SameSite=None',
		url,
		psl,
		{ source: 'http', now },
	);
	assert.ok(full);
	assert.equal(full.domain, 'example.com');
	assert.equal(full.hostOnly, false);
	assert.equal(full.path, '/');
	assert.equal(full.secure, true);
	assert.equal(full.httpOnly, true);
	assert.equal(full.sameSite, 'none');
	assert.equal(full.expires, now + 60_000);
	assert.equal(
		cookieMatches(full, new URL('https://other.example.com/x'), now),
		true,
	);
	assert.equal(
		cookieMatches(full, new URL('http://other.example.com/x'), now),
		false,
	);

	// Public suffix domain is rejected.
	const badPsl = parseCookie('a=1; Domain=com', url, psl, {
		source: 'http',
		now,
	});
	assert.equal(badPsl, null);

	// __Host- requires Secure, Path=/, and no Domain attribute.
	const hostBad = parseCookie(
		'__Host-s=1; Secure; Path=/; Domain=example.com',
		url,
		psl,
		{ source: 'http', now },
	);
	assert.equal(hostBad, null);
});
