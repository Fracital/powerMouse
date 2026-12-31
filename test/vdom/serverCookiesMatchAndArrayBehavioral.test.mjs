import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookies() {
	const outDir = join(
		tmpdir(),
		`stomp-cookies-match-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cookies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server Cookies: cookieMatches and BrowserCookieArray formatting', async () => {
	const { mod, cleanup } = await loadCookies();
	try {
		const base = {
			name: 'sid',
			value: 'abc',
			domain: 'example.com',
			hostOnly: false,
			path: '/app',
			secure: true,
			httpOnly: false,
			sameSite: 'lax',
			created: Date.now(),
		};

		// hostOnly vs domain matching, null context safe
		assert.equal(
			mod.cookieMatches(base, new URL('https://sub.example.com/app/x'), null),
			true,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, hostOnly: true },
				new URL('https://sub.example.com/app/x'),
			),
			false,
		);
		assert.equal(
			mod.cookieMatches(base, new URL('http://sub.example.com/app/x')),
			false,
		);
		assert.equal(
			mod.cookieMatches(base, new URL('https://sub.example.com/other')),
			false,
		);

		// SameSite=Lax allows top-level GET navigation, blocks cross-site subresource
		assert.equal(
			mod.cookieMatches(base, new URL('https://example.com/app'), {
				site: 'cross-site',
				navigation: true,
				method: 'GET',
			}),
			true,
		);
		assert.equal(
			mod.cookieMatches(base, new URL('https://example.com/app'), {
				site: 'cross-site',
				navigation: false,
				method: 'GET',
			}),
			false,
		);

		// Lax+POST grace window for default SameSite
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSiteDefault: true, created: Date.now() },
				new URL('https://example.com/app'),
				{ site: 'cross-site', navigation: true, method: 'POST' },
			),
			true,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSiteDefault: true, created: Date.now() - 180_000 },
				new URL('https://example.com/app'),
				{ site: 'cross-site', navigation: true, method: 'POST' },
			),
			false,
		);

		// SameSite=Strict blocks cross-site navigation
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSite: 'strict' },
				new URL('https://example.com/app'),
				{ site: 'cross-site', navigation: true, method: 'GET' },
			),
			false,
		);

		// BrowserCookieArray toString() and header()
		const arr = new mod.BrowserCookieArray(
			{ ...base, name: 'a', value: '1' },
			{ ...base, name: '', value: 'bare' },
		);
		assert.equal(arr.toString(), 'a=1; bare');
		assert.equal(arr.header(), 'a=1; bare');

		// Cookie with non-UTF-8 bytes hides toString() line
		const byteArr = new mod.BrowserCookieArray({
			...base,
			name: 'bin',
			value: '\xff',
			bytes: true,
		});
		assert.equal(byteArr.toString(), '');
		assert.equal(byteArr.header(), 'bin=\xff');
	} finally {
		cleanup();
	}
});
