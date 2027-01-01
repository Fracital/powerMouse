import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadJar() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/cookieJar.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { DirectCookieJar } = await loadJar();

describe('DirectCookieJar RFC 6265bis __Secure- and __Host- prefixes', () => {
	const httpsRoot = new URL('https://example.com/');
	const httpsSub = new URL('https://sub.example.com/');
	const httpRoot = new URL('http://example.com/');

	test('__Secure- requires Secure flag and https scheme', () => {
		const jar = new DirectCookieJar();
		jar.setFromHeader(httpsRoot, '__Secure-bad=1; Path=/');
		jar.setFromHeader(httpRoot, '__Secure-http=1; Path=/; Secure');
		jar.setFromHeader(httpsRoot, '__Secure-ok=1; Path=/; Secure');
		assert.equal(jar.getHeader(httpsRoot), '__Secure-ok=1');
		assert.equal(jar.getHeader(httpRoot), '');
	});

	test('__Host- requires Secure flag, https scheme, no Domain attribute, and Path=/', () => {
		const jar = new DirectCookieJar();
		jar.setFromHeader(
			httpsRoot,
			'__Host-dom=1; Domain=example.com; Path=/; Secure',
		);
		jar.setFromHeader(httpsRoot, '__Host-path=1; Path=/app; Secure');
		jar.setFromHeader(httpsRoot, '__Host-nosec=1; Path=/');
		jar.setFromHeader(httpRoot, '__Host-http=1; Path=/; Secure');
		jar.setFromHeader(httpsRoot, '__Host-ok=1; Path=/; Secure');

		assert.equal(jar.getHeader(httpsRoot), '__Host-ok=1');
		assert.equal(jar.getHeader(httpsSub), '');
	});
});
