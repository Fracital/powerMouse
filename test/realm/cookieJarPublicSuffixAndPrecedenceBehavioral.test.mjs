import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w590-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCookieJar rejects public suffixes, favors Max-Age over Expires, and copies list()', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const jar = new mod.VirtualCookieJar();
		const ukUrl = new URL('https://app.co.uk/');
		const auUrl = new URL('https://app.com.au/');
		const localUrl = new URL('http://localhost/');
		const exUrl = new URL('https://sub.example.com/app');

		// malformed cookies are safely ignored
		for (const bad of ['', '; ; ', 'noequals', '=val', '  =val']) {
			jar.setCookie(bad, exUrl);
		}
		assert.equal(jar.size, 0);

		// public suffixes and non-dotted hosts rejected as Domain
		jar.setCookie('a=1; Domain=co.uk', ukUrl);
		jar.setCookie('b=1; Domain=com.au', auUrl);
		jar.setCookie('c=1; Domain=localhost', localUrl);
		assert.equal(jar.size, 0);

		// leading dot normalized; Max-Age wins over trailing Expires
		jar.setCookie(
			'keep=yes; Domain=.example.com; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=bogus',
			exUrl,
		);
		assert.equal(jar.size, 1);

		const items = jar.list();
		assert.equal(items[0].domain, 'example.com');
		assert.equal(items[0].sameSite, 'Lax');
		assert.ok(items[0].expires > Date.now());

		// mutating list() item does not mutate jar
		items[0].value = 'tampered';
		assert.equal(jar.getCookieHeader(exUrl), 'keep=yes');

		jar.clear();
		assert.equal(jar.size, 0);
	} finally {
		await cleanup();
	}
});
