import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadEnvironment() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { VirtualStorage, VirtualCookieJar, VirtualLocation, parseCSPHeader } from './src/realm/environment.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/environment.ts behavioral', () => {
	test('VirtualStorage supports key/get/set/remove/clear/snapshot and string coercion', async () => {
		const { VirtualStorage } = await loadEnvironment();
		const store = new VirtualStorage();

		assert.equal(store.length, 0);
		assert.equal(store.key(0), null);
		assert.equal(store.key(-1), null);
		assert.equal(store.getItem('missing'), null);

		store.setItem('a', '1');
		store.setItem(2, 99);
		assert.equal(store.length, 2);
		assert.equal(store.key(0), 'a');
		assert.equal(store.key(1), '2');
		assert.equal(store.key(2), null);
		assert.equal(store.getItem('2'), '99');
		assert.deepEqual({ ...store.snapshot() }, { a: '1', 2: '99' });

		store.removeItem('a');
		assert.equal(store.length, 1);
		assert.equal(store.getItem('a'), null);

		store.clear();
		assert.equal(store.length, 0);
		assert.deepEqual({ ...store.snapshot() }, {});
	});

	test('VirtualCookieJar enforces domain, path, secure, httpOnly, max-age, expires, and public suffix rules', async () => {
		const { VirtualCookieJar } = await loadEnvironment();
		const jar = new VirtualCookieJar();
		const httpsUrl = new URL('https://app.example.com/shop/cart');
		const httpUrl = new URL('http://app.example.com/shop/cart');

		jar.setCookie(
			'sid=abc; Domain=example.com; Path=/shop; Secure; HttpOnly; SameSite=Strict',
			httpsUrl,
			true,
		);
		// Non-HTTP script cannot overwrite existing HttpOnly cookie.
		jar.setCookie('sid=evil; Domain=example.com; Path=/shop', httpsUrl, false);
		// Non-HTTPS origin cannot set a Secure cookie.
		jar.setCookie('sec=no; Secure', httpUrl, true);
		// Public suffix and mismatched domains are rejected.
		jar.setCookie('ps=bad; Domain=co.uk', new URL('https://foo.co.uk/'), true);
		jar.setCookie('xd=bad; Domain=other.com', httpsUrl, true);
		// Non-HTTPS origin cannot set HttpOnly via script either.
		jar.setCookie('vis=ok; HttpOnly; Path=/', httpsUrl, false);
		// Already-expired cookie deletes existing entry.
		jar.setCookie('tmp=1; Max-Age=60', httpsUrl, false);
		jar.setCookie('tmp=1; Max-Age=0', httpsUrl, false);
		// Max-Age takes precedence over Expires.
		jar.setCookie(
			'keep=yes; Max-Age=300; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
			httpsUrl,
			false,
		);

		assert.equal(
			jar.getCookieHeader(httpsUrl, true),
			'sid=abc; vis=ok; keep=yes',
		);
		assert.equal(jar.getCookieHeader(httpsUrl, false), 'vis=ok; keep=yes');
		assert.equal(jar.getCookieHeader(httpUrl, true), 'vis=ok; keep=yes');
		assert.equal(
			jar.getCookieHeader(new URL('https://app.example.com/other'), true),
			'vis=ok; keep=yes',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://app.example.com/shopping'), true),
			'vis=ok; keep=yes',
		);

		assert.equal(jar.size, 3);
		const listed = jar.list();
		const sid = listed.find((c) => c.name === 'sid');
		assert.equal(sid.domain, 'example.com');
		assert.equal(sid.path, '/shop');
		assert.equal(sid.secure, true);
		assert.equal(sid.httpOnly, true);
		assert.equal(sid.sameSite, 'Strict');

		jar.clear();
		assert.equal(jar.size, 0);
	});

	test('VirtualLocation updates URL parts, invokes navigation callback, and parses CSP headers', async () => {
		const { VirtualLocation, parseCSPHeader } = await loadEnvironment();
		const events = [];
		const loc = new VirtualLocation(
			new URL('https://example.com:8443/a/b?x=1#top'),
			(url, replace) => {
				events.push({ url, replace });
			},
		);

		assert.equal(loc.origin, 'https://example.com:8443');
		assert.equal(loc.protocol, 'https:');
		assert.equal(loc.host, 'example.com:8443');
		assert.equal(loc.hostname, 'example.com');
		assert.equal(loc.port, '8443');
		assert.equal(loc.pathname, '/a/b');
		assert.equal(loc.search, '?x=1');
		assert.equal(loc.hash, '#top');
		assert.equal(loc.toString(), 'https://example.com:8443/a/b?x=1#top');

		loc.pathname = '/c';
		loc.search = '?y=2';
		loc.hash = '#end';
		loc.assign('/next');
		loc.replace('/final?z=3');
		loc.reload();

		assert.equal(loc.href, 'https://example.com:8443/final?z=3');
		assert.equal(loc.toURL().pathname, '/final');
		assert.deepEqual(events.slice(-3), [
			{ url: 'https://example.com:8443/next', replace: false },
			{ url: 'https://example.com:8443/final?z=3', replace: true },
			{ url: 'https://example.com:8443/final?z=3', replace: true },
		]);

		const csp = parseCSPHeader(
			"default-src 'self'; SCRIPT-SRC 'self' https://cdn.example.com; script-src 'none'; ; img-src data:",
		);
		assert.deepEqual(
			{ ...csp },
			{
				'default-src': ["'self'"],
				'script-src': ["'self'", 'https://cdn.example.com'],
				'img-src': ['data:'],
			},
		);
	});
});
