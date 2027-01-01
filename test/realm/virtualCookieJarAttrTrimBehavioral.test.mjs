import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('VirtualCookieJar.setCookie trims attribute names and values accurately', async () => {
	const { VirtualCookieJar } = await loadModule('src/realm/environment.ts');
	const jar = new VirtualCookieJar();
	const url = new URL('https://sub.example.com/a/b');

	jar.setCookie(
		'session=abc;  Path = /a ; Domain = example.com ; Secure ; HttpOnly ; SameSite = Strict ',
		url,
		true,
	);
	jar.setCookie('plain=1; Path=/; Secure', url, true);
	// Attribute with no '=' after a flag should parse cleanly.
	jar.setCookie('flag=yes; Secure; Path=/a/b', url, true);

	const list = jar.list();
	const session = list.find((c) => c.name === 'session');
	assert.ok(session);
	assert.equal(session.value, 'abc');
	assert.equal(session.path, '/a');
	assert.equal(session.domain, 'example.com');
	assert.equal(session.secure, true);
	assert.equal(session.httpOnly, true);
	assert.equal(session.sameSite, 'Strict');

	assert.equal(
		jar.getCookieHeader(url, true),
		'flag=yes; session=abc; plain=1',
	);
	assert.equal(jar.getCookieHeader(url, false), 'flag=yes; plain=1');
});
