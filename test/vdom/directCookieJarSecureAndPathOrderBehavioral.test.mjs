import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/direct/cookieJar.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { DirectCookieJar } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#direct-cookie-w779`
);

test('DirectCookieJar rejects Secure cookies set over plain http', () => {
	const jar = new DirectCookieJar();
	const httpUrl = new URL('http://example.com/');
	const httpsUrl = new URL('https://example.com/');

	jar.setFromHeader(httpUrl, 'plain_sec=1; Path=/; Secure');
	jar.setFromHeader(httpUrl, '__Secure-http=1; Path=/; Secure');
	assert.equal(jar.getHeader(httpsUrl), '');
	assert.equal(jar.getHeader(httpUrl), '');

	jar.setFromHeader(httpsUrl, 'real_sec=2; Path=/; Secure');
	assert.equal(jar.getHeader(httpsUrl), 'real_sec=2');
	assert.equal(jar.getHeader(httpUrl), '');
});

test('DirectCookieJar.getHeader sorts longer matching paths first', () => {
	const jar = new DirectCookieJar();
	const origin = new URL('https://example.com/');

	jar.setFromHeader(origin, 'short=1; Path=/');
	jar.setFromHeader(origin, 'mid=2; Path=/a');
	jar.setFromHeader(origin, 'long=3; Path=/a/b');

	assert.equal(
		jar.getHeader(new URL('https://example.com/a/b/c')),
		'long=3; mid=2; short=1',
	);
	assert.equal(
		jar.getHeader(new URL('https://example.com/a/z')),
		'mid=2; short=1',
	);
	assert.equal(jar.getHeader(new URL('https://example.com/other')), 'short=1');
});
