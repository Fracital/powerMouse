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
		`stomp-cookies-rfc-test-${process.pid}-${Date.now()}`,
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

test('server Cookies: RFC 6265 helpers (malformedPart, isIP, isSecureURL, domainMatches, defaultPath, pathMatches, compareCookies)', async () => {
	const { mod, cleanup } = await loadCookies();
	try {
		assert.equal(mod.malformedPart('ok=value'), false);
		assert.equal(mod.malformedPart('a\tb'), true);
		assert.equal(mod.malformedPart('a;b'), true);
		assert.equal(mod.malformedPart('a\x00b'), true);
		assert.equal(mod.malformedPart('a\x7fb'), true);

		assert.equal(mod.isIP('127.0.0.1'), true);
		assert.equal(mod.isIP('[::1]'), true);
		assert.equal(mod.isIP('example.com'), false);
		assert.equal(mod.isIP('123example.com'), false);

		assert.equal(mod.isSecureURL(new URL('https://example.com/')), true);
		assert.equal(mod.isSecureURL(new URL('wss://example.com/')), true);
		assert.equal(mod.isSecureURL(new URL('http://localhost:3000/')), true);
		assert.equal(mod.isSecureURL(new URL('http://app.localhost/')), true);
		assert.equal(mod.isSecureURL(new URL('http://127.0.0.2/')), true);
		assert.equal(mod.isSecureURL(new URL('http://[::1]:8080/')), true);
		assert.equal(mod.isSecureURL(new URL('http://example.com/')), false);
		assert.equal(mod.isSecureURL(new URL('ftp://example.com/')), false);

		assert.equal(mod.domainMatches('example.com', 'example.com'), true);
		assert.equal(mod.domainMatches('sub.example.com', 'example.com'), true);
		assert.equal(mod.domainMatches('notexample.com', 'example.com'), false);
		assert.equal(mod.domainMatches('127.0.0.1', '0.0.1'), false);

		assert.equal(mod.defaultPath(''), '/');
		assert.equal(mod.defaultPath('/'), '/');
		assert.equal(mod.defaultPath('/foo'), '/');
		assert.equal(mod.defaultPath('/foo/bar'), '/foo');
		assert.equal(mod.defaultPath('/foo/bar/'), '/foo/bar');

		assert.equal(mod.pathMatches('/foo', '/foo'), true);
		assert.equal(mod.pathMatches('/foo/bar', '/foo'), true);
		assert.equal(mod.pathMatches('/foo/bar', '/foo/'), true);
		assert.equal(mod.pathMatches('/foobar', '/foo'), false);

		const ordered = [
			{ path: '/', created: 1 },
			{ path: '/a/b', created: 3 },
			{ path: '/a/b', created: 2 },
			{ path: '/a', created: 1 },
		].sort(mod.compareCookies);
		assert.deepEqual(ordered, [
			{ path: '/a/b', created: 2 },
			{ path: '/a/b', created: 3 },
			{ path: '/a', created: 1 },
			{ path: '/', created: 1 },
		]);
	} finally {
		cleanup();
	}
});
