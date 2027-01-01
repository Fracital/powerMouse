import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadJar() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { DirectCookieJar } from './src/direct/cookieJar.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).DirectCookieJar;
}

test('DirectCookieJar getHeader iterates bucket.values() without domainMatches concat and keeps hostOnly/IP/domain parity', async () => {
	const src = fs.readFileSync('src/direct/cookieJar.ts', 'utf8');
	assert.match(src, /for \(const c of bucket\.values\(\)\)/);
	assert.match(src, /if \(!isExactHost && c\.hostOnly\) continue;/);
	assert.doesNotMatch(src, /matched\.map\(/);

	const DirectCookieJar = await loadJar();
	const jar = new DirectCookieJar();

	// Host-only cookie on parent domain must not leak to subdomain.
	jar.setFromHeader(new URL('https://example.com/'), 'hostonly=parent');
	// Domain cookie on parent domain must match both parent and subdomain.
	jar.setFromHeader(
		new URL('https://example.com/'),
		'shared=yes; Domain=example.com; Path=/',
	);
	// Subdomain-specific cookie with longer path sorts ahead of shorter paths.
	jar.setFromHeader(
		new URL('https://sub.example.com/app/'),
		'sublong=1; Path=/app',
	);
	// HttpOnly and Secure filtering.
	jar.setFromHeader(
		new URL('https://sub.example.com/app/'),
		'secret=hid; HttpOnly; Secure; Path=/',
	);
	// Expired cookie is lazily evicted.
	jar.setFromHeader(
		new URL('https://sub.example.com/app/'),
		'old=gone; Max-Age=-1; Path=/',
	);
	// IP host stays host-only.
	jar.setFromHeader(
		new URL('https://127.0.0.1/'),
		'ip=1; Domain=127.0.0.1; Path=/',
	);

	assert.equal(
		jar.getHeader(new URL('https://example.com/')),
		'hostonly=parent; shared=yes',
	);
	assert.equal(
		jar.getHeader(new URL('https://sub.example.com/app/page'), false),
		'sublong=1; secret=hid; shared=yes',
	);
	assert.equal(
		jar.getHeader(new URL('https://sub.example.com/app/page'), true),
		'sublong=1; shared=yes',
	);
	assert.equal(
		jar.getHeader(new URL('http://sub.example.com/app/page'), false),
		'sublong=1; shared=yes',
	);
	assert.equal(jar.getHeader(new URL('https://127.0.0.1/')), 'ip=1');
});
