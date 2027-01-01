import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/direct/cookieJar.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { DirectCookieJar } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('DirectCookieJar multi-bucket getHeader and indexOf setFromHeader preserve exact path sorting and expiry', () => {
	const jar = new DirectCookieJar();
	const subUrl = new URL('https://app.example.com/a/b/c');
	assert.equal(jar.getHeader(subUrl), '');

	// Host-only shorter path + parent domain longer path triggers cross-bucket sort backfill
	jar.setFromHeader(subUrl, 'h1=1; Path=/a');
	jar.setFromHeader(subUrl, 'p_long=2; Domain=example.com; Path=/a/b');
	jar.setFromHeader(subUrl, 'p_short=3; Domain=example.com; Path=/');
	assert.equal(jar.getHeader(subUrl), 'p_long=2; h1=1; p_short=3');

	// Ordered multi-bucket case (no backfill needed)
	const jar2 = new DirectCookieJar();
	jar2.setFromHeader(subUrl, 'h_long=1; Path=/a/b');
	jar2.setFromHeader(subUrl, 'p_root=2; Domain=example.com; Path=/');
	assert.equal(jar2.getHeader(subUrl), 'h_long=1; p_root=2');

	// HttpOnly and max-age=0 deletion
	jar2.setFromHeader(subUrl, 'sec=9; HttpOnly; Secure; Path=/');
	assert.equal(jar2.getHeader(subUrl, false), 'h_long=1; sec=9; p_root=2');
	assert.equal(jar2.getHeader(subUrl, true), 'h_long=1; p_root=2');
	jar2.setFromHeader(
		subUrl,
		'p_root=bye; Domain=example.com; Path=/; Max-Age=0',
	);
	assert.equal(jar2.getHeader(subUrl, true), 'h_long=1');
});
