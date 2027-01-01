import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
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

test('DirectCookieJar enforces HttpOnly, Secure, domain/path boundaries, and Max-Age=0 (E895/E896/E897)', async () => {
	const { mod, cleanup } = await loadModule(
		'src/direct/cookieJar.ts',
		'directCookieJar',
	);
	try {
		const jar = new mod.DirectCookieJar();
		const httpsUrl = new URL('https://sub.ex.com/foo/bar/baz');
		const httpUrl = new URL('http://sub.ex.com/foo/bar/baz');

		// HttpOnly cookie cannot be created, overwritten, or deleted from script
		jar.setFromHeader(httpsUrl, 'sid=server; Path=/; HttpOnly');
		jar.setFromHeader(httpsUrl, 'sid=script; Path=/', true);
		jar.setFromHeader(httpsUrl, 'sid=; Path=/; Max-Age=0', true);
		assert.equal(jar.getHeader(httpsUrl), 'sid=server');
		assert.equal(jar.getHeader(httpsUrl, true), '');

		// Secure Domain cookie cannot be overwritten by plain http:// request
		jar.setFromHeader(httpsUrl, 'tok=sec; Domain=ex.com; Path=/; Secure');
		jar.setFromHeader(httpUrl, 'tok=plain; Domain=ex.com; Path=/');
		assert.equal(jar.getHeader(httpUrl).includes('tok=sec'), false);
		assert.equal(jar.getHeader(httpsUrl).includes('tok=sec'), true);

		// Cross-domain Domain attribute is rejected
		jar.setFromHeader(httpsUrl, 'evil=1; Domain=other.com; Path=/');
		assert.equal(
			jar.getHeader(new URL('https://other.com/')).includes('evil='),
			false,
		);

		// Default path is /foo/bar for /foo/bar/baz
		jar.setFromHeader(httpsUrl, 'def=1');
		assert.equal(
			jar
				.getHeader(new URL('https://sub.ex.com/foo/bar/other'))
				.includes('def=1'),
			true,
		);
		assert.equal(
			jar.getHeader(new URL('https://sub.ex.com/foo/other')).includes('def=1'),
			false,
		);

		// Path boundary: /ab does not match /abc
		const pathJar = new mod.DirectCookieJar();
		pathJar.setFromHeader(new URL('https://p.ex.com/'), 'p=1; Path=/ab');
		assert.equal(pathJar.getHeader(new URL('https://p.ex.com/ab')), 'p=1');
		assert.equal(pathJar.getHeader(new URL('https://p.ex.com/ab/c')), 'p=1');
		assert.equal(pathJar.getHeader(new URL('https://p.ex.com/abc')), '');

		// Path sorting: longer path precedes shorter path
		const sortJar = new mod.DirectCookieJar();
		sortJar.setFromHeader(new URL('https://s.ex.com/'), 'short=1; Path=/a');
		sortJar.setFromHeader(new URL('https://s.ex.com/'), 'long=2; Path=/a/b');
		assert.equal(
			sortJar.getHeader(new URL('https://s.ex.com/a/b/c')),
			'long=2; short=1',
		);

		// Max-Age=0 deletes an existing cookie
		sortJar.setFromHeader(
			new URL('https://s.ex.com/'),
			'long=; Path=/a/b; Max-Age=0',
		);
		assert.equal(
			sortJar.getHeader(new URL('https://s.ex.com/a/b/c')),
			'short=1',
		);

		// IPv4 Domain=127.0.0.1 stays host-only
		const ipJar = new mod.DirectCookieJar();
		ipJar.setFromHeader(
			new URL('http://127.0.0.1/'),
			'ip=1; Domain=127.0.0.1; Path=/',
		);
		assert.equal(ipJar.getHeader(new URL('http://127.0.0.1/')), 'ip=1');
		assert.equal(ipJar.getHeader(new URL('http://127.0.0.2/')), '');
	} finally {
		cleanup();
	}
});

test('DirectCache parseCacheControl handles directives, quoted max-age, and rejects negative/no-store (E898)', async () => {
	const { mod, cleanup } = await loadModule(
		'src/direct/cache.ts',
		'directCache',
	);
	try {
		const { parseCacheControl } = mod;
		assert.deepEqual(parseCacheControl('no-store'), { cacheable: false });
		assert.deepEqual(parseCacheControl('no-cache'), { cacheable: false });
		assert.deepEqual(parseCacheControl('public, max-age=-5'), {
			cacheable: false,
		});
		assert.deepEqual(parseCacheControl('public, max-age=0'), {
			cacheable: false,
		});
		assert.deepEqual(parseCacheControl('public, max-age=60'), {
			cacheable: true,
			maxAgeMs: 60_000,
		});
		assert.deepEqual(parseCacheControl('public, max-age="120"'), {
			cacheable: true,
			maxAgeMs: 120_000,
		});
		assert.deepEqual(parseCacheControl(null), { cacheable: true });
	} finally {
		cleanup();
	}
});
