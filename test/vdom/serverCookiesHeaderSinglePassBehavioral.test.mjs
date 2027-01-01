import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { BrowserCookieArray } = await loadModule('src/server/Cookies.ts');

function mkCookie(name, value, overrides = {}) {
	return {
		id: `${name}:${value.length}:${overrides.path ?? '/'}`,
		name,
		value,
		domain: 'site.example',
		hostOnly: true,
		path: '/',
		secure: true,
		httpOnly: false,
		sameSite: 'lax',
		expires: Date.now() + 60_000,
		created: 1,
		...overrides,
	};
}

describe('src/server/Cookies BrowserCookieArray.header single-pass', () => {
	test('formats empty, normal, nameless, unicode, and byte-string cookies', () => {
		const empty = new BrowserCookieArray();
		assert.equal(empty.header(), '');

		const normal = new BrowserCookieArray(
			mkCookie('a', '1'),
			mkCookie('', 'bare'),
			mkCookie('b', 'two'),
		);
		assert.equal(normal.header(), 'a=1; bare; b=two');

		const utf8 = new BrowserCookieArray(
			mkCookie('u', 'caf\u00e9'),
			mkCookie('e', '\ud83d\ude00'),
			mkCookie('raw', '\u00ff', { bytes: true }),
		);
		assert.equal(
			utf8.header(),
			'u=caf\u00c3\u00a9; e=\u00f0\u009f\u0098\u0080; raw=\u00ff',
		);
	});

	test('caps oversized jars by path, domain, and created order while preserving emission order', () => {
		const big = 'x'.repeat(16 * 1024);
		const arr = new BrowserCookieArray(
			mkCookie('short', big, {
				path: '/',
				domain: 'site.example',
				created: 10,
			}),
			mkCookie('deep', 'ok', {
				path: '/a/b/c',
				domain: 'site.example',
				created: 1,
			}),
			mkCookie('new', big, {
				path: '/',
				domain: 'sub.site.example',
				created: 20,
			}),
		);
		const header = arr.header();
		assert.ok(header.length <= 32 * 1024);
		assert.equal(header, `deep=ok; new=${big}`);
	});

	test('keeps all cookies when conservative 3x upper bound exceeds limit but exact bytes fit', () => {
		const med = 'a'.repeat(12 * 1024);
		const arr = new BrowserCookieArray(mkCookie('c', med));
		// 12 KiB * 3 = 36 KiB > 32 KiB upper bound, but exact ASCII length fits.
		assert.equal(arr.header(), `c=${med}`);
	});
});
