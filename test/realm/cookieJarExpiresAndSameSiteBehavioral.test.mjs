import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w387-beh-'));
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

test('VirtualCookieJar SameSite parsing and Max-Age precedence over Expires', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const jar = new mod.VirtualCookieJar();
		const url = new URL('https://ss.example/');

		jar.setCookie('s1=a; SameSite=Strict', url, true);
		jar.setCookie('s2=b; SameSite=None; Secure', url, true);
		jar.setCookie('s3=c; SameSite=InvalidValue', url, true);
		const byName = new Map(jar.list().map((c) => [c.name, c]));
		assert.equal(byName.get('s1').sameSite, 'Strict');
		assert.equal(byName.get('s2').sameSite, 'None');
		assert.equal(byName.get('s3').sameSite, 'Lax');

		// Max-Age=0 overrides future Expires and deletes cookie
		jar.setCookie(
			'override=1; Expires=Wed, 01 Jan 2099 00:00:00 GMT; Max-Age=0',
			url,
			true,
		);
		assert.equal(jar.getCookieHeader(url).includes('override='), false);

		// past Expires deletes cookie when Max-Age absent
		jar.setCookie('old=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', url, true);
		assert.equal(jar.getCookieHeader(url).includes('old='), false);

		// positive Max-Age overrides past Expires and keeps cookie
		jar.setCookie(
			'kept=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=3600',
			url,
			true,
		);
		assert.match(jar.getCookieHeader(url), /kept=1/);

		// empty Max-Age= is ignored so valid Expires applies
		jar.setCookie(
			'emptyMa=1; Max-Age=; Expires=Wed, 01 Jan 2099 00:00:00 GMT',
			url,
			true,
		);
		assert.match(jar.getCookieHeader(url), /emptyMa=1/);
	} finally {
		await cleanup();
	}
});
