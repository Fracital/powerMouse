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

test('VirtualCookieJar.getCookieHeader fast paths empty, single, sorted, and unsorted paths', async () => {
	const { VirtualCookieJar } = await loadModule('src/realm/environment.ts');

	const url = new URL('https://example.com/a/b/c');
	const httpUrl = new URL('http://example.com/a/b/c');
	const jar = new VirtualCookieJar();

	// Empty jar.
	assert.equal(jar.getCookieHeader(url), '');

	// Single cookie fast path + Secure / HttpOnly filtering.
	jar.setCookie('tok=1; Path=/; Secure; HttpOnly', url, true);
	assert.equal(jar.getCookieHeader(url, true), 'tok=1');
	assert.equal(jar.getCookieHeader(url, false), '');
	assert.equal(jar.getCookieHeader(httpUrl, true), '');

	// Same-path insertion order preserved without sorting.
	jar.setCookie('second=2; Path=/', url, true);
	jar.setCookie('third=3; Path=/', url, true);
	assert.equal(jar.getCookieHeader(url, true), 'tok=1; second=2; third=3');

	// Longer paths inserted later still sort ahead of shorter paths.
	jar.setCookie('mid=4; Path=/a', url, true);
	jar.setCookie('deep=5; Path=/a/b', url, true);
	assert.equal(
		jar.getCookieHeader(url, true),
		'deep=5; mid=4; tok=1; second=2; third=3',
	);
	assert.equal(
		jar.getCookieHeader(url, false),
		'deep=5; mid=4; second=2; third=3',
	);
});
