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

test('VirtualCookieJar matches subdomain boundaries and prunes expired cookies inline', async () => {
	const { VirtualCookieJar } = await loadModule('src/realm/environment.ts');
	const jar = new VirtualCookieJar();
	const exUrl = new URL('https://example.com/');
	const subUrl = new URL('https://sub.example.com/');
	const evilUrl = new URL('https://notexample.com/');
	const dotUrl = new URL('https://.example.com/');

	jar.setCookie('dom=1; Domain=example.com; Path=/; Secure', exUrl, true);
	jar.setCookie('host=2; Path=/; Secure', subUrl, true);

	assert.equal(jar.getCookieHeader(exUrl), 'dom=1');
	assert.equal(jar.getCookieHeader(subUrl), 'dom=1; host=2');
	assert.equal(jar.getCookieHeader(evilUrl), '');
	assert.equal(jar.getCookieHeader(dotUrl), '');

	// Inline expiry prunes past cookies without hiding live ones.
	const past = new Date(Date.now() - 60_000).toUTCString();
	jar.setCookie(
		`old=3; Domain=example.com; Path=/; Expires=${past}`,
		exUrl,
		true,
	);
	jar.setCookie('soon=4; Domain=example.com; Path=/; Max-Age=60', exUrl, true);
	assert.equal(jar.getCookieHeader(exUrl), 'dom=1; soon=4');
	assert.equal(jar.size, 3);
});
