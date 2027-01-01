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

test('VirtualCookieJar enforces RFC 6265 path boundary matching across root, slash, and prefix paths', async () => {
	const { VirtualCookieJar } = await loadModule('src/realm/environment.ts');
	const jar = new VirtualCookieJar();
	const base = new URL('https://example.com/');

	jar.setCookie('root=1; Path=/', base, true);
	jar.setCookie('dir=2; Path=/app', base, true);
	jar.setCookie('slash=3; Path=/app/', base, true);
	jar.setCookie('deep=4; Path=/app/sub', base, true);

	assert.equal(jar.getCookieHeader(new URL('https://example.com/')), 'root=1');
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/apple')),
		'root=1',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/app')),
		'dir=2; root=1',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/app/')),
		'slash=3; dir=2; root=1',
	);
	assert.equal(
		jar.getCookieHeader(new URL('https://example.com/app/sub/page')),
		'deep=4; slash=3; dir=2; root=1',
	);
});
