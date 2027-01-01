import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookies() {
	const entry = path.resolve('src/server/Cookies.ts');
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

test('Cookies defaultPath, pathMatches, domainMatches, compareCookies, and forScript', async () => {
	const { defaultPath, pathMatches, domainMatches, compareCookies, forScript } =
		await loadCookies();

	assert.equal(defaultPath(''), '/');
	assert.equal(defaultPath('/'), '/');
	assert.equal(defaultPath('/a'), '/');
	assert.equal(defaultPath('/a/'), '/a');
	assert.equal(defaultPath('/a/b/c'), '/a/b');
	assert.equal(defaultPath('noslash'), '/');

	assert.equal(pathMatches('/foo', '/foo'), true);
	assert.equal(pathMatches('/foo/bar', '/foo'), true);
	assert.equal(pathMatches('/foobar', '/foo'), false);
	assert.equal(pathMatches('/a/b', '/a/'), true);

	assert.equal(domainMatches('example.com', 'example.com'), true);
	assert.equal(domainMatches('a.example.com', 'example.com'), true);
	assert.equal(domainMatches('notexample.com', 'example.com'), false);
	assert.equal(domainMatches('127.0.0.1', '0.0.1'), false);

	const cLong = { path: '/a/b', created: 200 };
	const cShortEarly = { path: '/a', created: 100 };
	const cShortLate = { path: '/a', created: 300 };
	assert.ok(compareCookies(cLong, cShortEarly) < 0);
	assert.ok(compareCookies(cShortEarly, cShortLate) < 0);

	assert.deepEqual(
		forScript([
			{ name: 'pub', httpOnly: false },
			{ name: 'priv', httpOnly: true },
		]),
		[{ name: 'pub', httpOnly: false }],
	);
});

test('parseCookie enforces Max-Age precedence, leading-dot Domain, and public suffix rejection', async () => {
	const { parseCookie } = await loadCookies();
	const now = 1_700_000_000_000;
	const url = new URL('https://sub.example.com/app/page');
	const publicSuffix = (host) =>
		host === 'com' || host === 'github.io' ? host : 'com';

	// Max-Age overrides Expires
	const c1 = parseCookie(
		'a=1; Max-Age=60; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Domain=.example.com',
		url,
		publicSuffix,
		{ now },
	);
	assert.ok(c1 !== null);
	assert.equal(c1.domain, 'example.com');
	assert.equal(c1.hostOnly, false);
	assert.equal(c1.expires, now + 60_000);
	assert.equal(c1.path, '/app');

	// Zero/negative Max-Age sets expired timestamp
	const c2 = parseCookie('b=2; Max-Age=0', url, publicSuffix, { now });
	assert.ok(c2 !== null);
	assert.ok(c2.expires <= now);

	// Domain equal to public suffix is rejected
	const c3 = parseCookie(
		'c=3; Domain=github.io',
		new URL('https://user.github.io/'),
		publicSuffix,
		{ now },
	);
	assert.equal(c3, null);
});
