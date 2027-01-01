import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/realm/environment.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualCookieJar } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('VirtualCookieJar enforces hostOnly cookies and RFC 6265 default-path', () => {
	const jar = new VirtualCookieJar();

	// Host-only cookie and __Host-* cookie must not be sent to subdomains.
	jar.setCookie(
		'sid=123; HttpOnly; Secure; Path=/dir',
		new URL('https://app.example.com/dir/page'),
		true,
	);
	jar.setCookie(
		'__Host-tok=abc; Secure; Path=/',
		new URL('https://app.example.com/'),
		true,
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://app.example.com/dir/page'), true),
		'sid=123; __Host-tok=abc',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://sub.app.example.com/dir/page'), true),
		'',
	);

	// Domain= cookie is sent to subdomains.
	jar.setCookie(
		'shared=yes; Domain=app.example.com; Path=/',
		new URL('https://app.example.com/'),
		true,
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://sub.app.example.com/'), true),
		'shared=yes',
	);

	// RFC 6265 default-path from request pathname.
	const pathJar = new VirtualCookieJar();
	pathJar.setCookie('k=v', new URL('https://example.com/a/b/page.html'), true);
	assert.equal(
		pathJar.getCookieHeader(new URL('https://example.com/a/b/other'), true),
		'k=v',
	);
	assert.equal(
		pathJar.getCookieHeader(new URL('https://example.com/a/b'), true),
		'k=v',
	);
	assert.equal(
		pathJar.getCookieHeader(new URL('https://example.com/x'), true),
		'',
	);
});
