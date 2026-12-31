import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w443-beh-'));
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

test('VirtualCookieJar enforces HttpOnly, Secure, Path, Domain, and Max-Age=0 deletion', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const jar = new mod.VirtualCookieJar();
		const httpsApp = new URL('https://sub.app.example/admin/panel');
		const httpApp = new URL('http://sub.app.example/admin/panel');
		const otherPath = new URL('https://sub.app.example/public');

		jar.setCookie('auth=secret; HttpOnly; Secure; Path=/admin', httpsApp, true);
		jar.setCookie('pref=dark; Domain=app.example; Path=/', httpsApp, true);
		// Script cannot overwrite an HttpOnly cookie.
		jar.setCookie('auth=tampered; Path=/admin', httpsApp, false);

		const httpHeader = jar.getCookieHeader(httpsApp, true);
		assert.ok(httpHeader.includes('auth=secret'));
		assert.ok(httpHeader.includes('pref=dark'));

		// Script view omits HttpOnly cookies.
		const jsHeader = jar.getCookieHeader(httpsApp, false);
		assert.equal(jsHeader.includes('auth='), false);
		assert.ok(jsHeader.includes('pref=dark'));

		// Secure cookies omitted over plain http://.
		const insecureHeader = jar.getCookieHeader(httpApp, true);
		assert.equal(insecureHeader.includes('auth='), false);
		assert.ok(insecureHeader.includes('pref=dark'));

		// Path scoping.
		assert.equal(jar.getCookieHeader(otherPath, true).includes('auth='), false);

		// Max-Age=0 deletes cookie.
		jar.setCookie(
			'pref=; Domain=app.example; Path=/; Max-Age=0',
			httpsApp,
			true,
		);
		assert.equal(jar.getCookieHeader(httpsApp, true).includes('pref='), false);

		jar.clear();
		assert.equal(jar.getCookieHeader(httpsApp, true), '');
	} finally {
		await cleanup();
	}
});
