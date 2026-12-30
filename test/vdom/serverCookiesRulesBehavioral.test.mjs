import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookiesModule() {
	const outDir = join(
		tmpdir(),
		`stomp-cookies-test-${process.pid}-${Date.now()}`,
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

test('server Cookies: malformedPart, isIP, isSecureURL, domainMatches, defaultPath, pathMatches', async () => {
	const { mod, cleanup } = await loadCookiesModule();
	try {
		assert.equal(mod.malformedPart('clean-value'), false);
		assert.equal(mod.malformedPart('bad;semi'), true);
		assert.equal(mod.malformedPart('bad\ttab'), true);
		assert.equal(mod.malformedPart('bad\nnewline'), true);
		assert.equal(mod.malformedPart('bad\x7fdel'), true);

		assert.equal(mod.isIP('127.0.0.1'), true);
		assert.equal(mod.isIP('[::1]'), true);
		assert.equal(mod.isIP('example.com'), false);

		assert.equal(mod.isSecureURL(new URL('https://example.com/')), true);
		assert.equal(mod.isSecureURL(new URL('wss://example.com/')), true);
		assert.equal(mod.isSecureURL(new URL('http://localhost/')), true);
		assert.equal(mod.isSecureURL(new URL('http://sub.localhost/')), true);
		assert.equal(mod.isSecureURL(new URL('http://127.0.0.1:8080/')), true);
		assert.equal(mod.isSecureURL(new URL('http://[::1]/')), true);
		assert.equal(mod.isSecureURL(new URL('http://example.com/')), false);
		assert.equal(mod.isSecureURL(new URL('ftp://example.com/')), false);

		assert.equal(mod.domainMatches('example.com', 'example.com'), true);
		assert.equal(mod.domainMatches('a.example.com', 'example.com'), true);
		assert.equal(mod.domainMatches('badexample.com', 'example.com'), false);
		assert.equal(mod.domainMatches('127.0.0.1', '0.0.1'), false);

		assert.equal(mod.defaultPath(''), '/');
		assert.equal(mod.defaultPath('/'), '/');
		assert.equal(mod.defaultPath('/a'), '/');
		assert.equal(mod.defaultPath('/a/b/c'), '/a/b');

		assert.equal(mod.pathMatches('/foo', '/foo'), true);
		assert.equal(mod.pathMatches('/foo/bar', '/foo'), true);
		assert.equal(mod.pathMatches('/foobar', '/foo'), false);
		assert.equal(mod.pathMatches('/a/b', '/a/'), true);
	} finally {
		cleanup();
	}
});

test('server Cookies: cookieMatches (Secure, SameSite Lax+POST grace, Partitioned) and compareCookies', async () => {
	const { mod, cleanup } = await loadCookiesModule();
	try {
		const now = Date.now();
		const base = {
			id: '1',
			name: 'sid',
			value: 'v',
			domain: 'example.com',
			hostOnly: false,
			path: '/app',
			secure: true,
			httpOnly: true,
			sameSite: 'lax',
			sameSiteDefault: true,
			created: now,
		};

		// Secure enforced on non-secure http
		assert.equal(
			mod.cookieMatches(base, new URL('https://sub.example.com/app/x')),
			true,
		);
		assert.equal(
			mod.cookieMatches(base, new URL('http://sub.example.com/app/x')),
			false,
		);

		// cross-site SameSite=Lax allows GET navigation and fresh default-Lax POST navigation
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
				navigation: true,
				method: 'POST',
			}),
			true,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, created: now - 130_000 },
				new URL('https://example.com/app'),
				{
					site: 'cross-site',
					navigation: true,
					method: 'POST',
				},
			),
			false,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSiteDefault: false },
				new URL('https://example.com/app'),
				{
					site: 'cross-site',
					navigation: true,
					method: 'POST',
				},
			),
			false,
		);

		// cross-site subresource blocks Lax and Strict, allows None
		assert.equal(
			mod.cookieMatches(base, new URL('https://example.com/app'), {
				site: 'cross-site',
				navigation: false,
			}),
			false,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSite: 'strict' },
				new URL('https://example.com/app'),
				{ site: 'cross-site', navigation: true, method: 'GET' },
			),
			false,
		);
		assert.equal(
			mod.cookieMatches(
				{ ...base, sameSite: 'none' },
				new URL('https://example.com/app'),
				{ site: 'cross-site', navigation: false },
			),
			true,
		);

		// Partitioned cookies match only their own partitionKey
		const partCookie = {
			...base,
			partitioned: true,
			partitionKey: 'https://top.example',
		};
		assert.equal(
			mod.cookieMatches(partCookie, new URL('https://example.com/app'), {
				partitionKey: 'https://top.example',
			}),
			true,
		);
		assert.equal(
			mod.cookieMatches(partCookie, new URL('https://example.com/app'), {
				partitionKey: 'https://other.example',
			}),
			false,
		);

		// compareCookies: longer path first, then earlier creation
		const list = [
			{ ...base, name: 'short-new', path: '/', created: 20 },
			{ ...base, name: 'short-old', path: '/', created: 10 },
			{ ...base, name: 'long-new', path: '/app/sub', created: 30 },
			{ ...base, name: 'long-old', path: '/app/sub', created: 5 },
		];
		list.sort(mod.compareCookies);
		assert.deepEqual(
			list.map((c) => c.name),
			['long-old', 'long-new', 'short-old', 'short-new'],
		);
	} finally {
		cleanup();
	}
});
