import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEnv() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/environment.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualCookieJar enforces __Host- and __Secure- prefixes, HttpOnly exclusion, and longer-path-first ordering', async () => {
	const { VirtualCookieJar } = await loadEnv();
	const jar = new VirtualCookieJar();
	const https = new URL('https://example.com/a/b/c');
	const http = new URL('http://example.com/a/b/c');

	// Rejected __Secure- and __Host- cookies
	jar.setCookie('__Secure-bad=1; Path=/', https, true);
	jar.setCookie('__Secure-http=1; Path=/; Secure', http, true);
	jar.setCookie(
		'__Host-dom=1; Domain=example.com; Path=/; Secure',
		https,
		true,
	);
	jar.setCookie('__Host-path=1; Path=/a; Secure', https, true);
	jar.setCookie('__Host-insecure=1; Path=/', https, true);
	assert.equal(jar.getCookieHeader(https, true), '');

	// Valid __Secure- and __Host- cookies
	jar.setCookie('__Secure-ok=1; Path=/; Secure', https, true);
	jar.setCookie('__Host-ok=2; Path=/; Secure', https, true);
	assert.equal(jar.getCookieHeader(https, true), '__Secure-ok=1; __Host-ok=2');

	// HttpOnly excluded when includeHttpOnly=false (and setCookie ignores HttpOnly when fromHttp=false)
	jar.setCookie('sid=abc; Path=/; HttpOnly', https, true);
	jar.setCookie('jsHttpOnly=no; Path=/; HttpOnly', https, false);
	assert.match(jar.getCookieHeader(https, true), /sid=abc/);
	assert.doesNotMatch(jar.getCookieHeader(https, false), /sid=abc/);
	const jsEntry = jar.list().find((c) => c.name === 'jsHttpOnly');
	assert.equal(jsEntry?.httpOnly, false);

	// Longer matching paths sorted first
	jar.clear();
	jar.setCookie('short=1; Path=/', https, true);
	jar.setCookie('mid=2; Path=/a', https, true);
	jar.setCookie('long=3; Path=/a/b', https, true);
	assert.equal(jar.getCookieHeader(https, false), 'long=3; mid=2; short=1');
});
