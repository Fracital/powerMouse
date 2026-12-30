import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w384-beh-'));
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

test('RealmEnvironment isolates localStorage, sessionStorage, cookies, and location', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const env1 = new mod.RealmEnvironment({
			url: 'https://site-a.example/page',
		});
		const env2 = new mod.RealmEnvironment({
			url: 'https://site-b.example/page',
		});

		env1.localStorage.setItem('k', 'a-local');
		env1.sessionStorage.setItem('k', 'a-session');
		assert.equal(env1.localStorage.getItem('k'), 'a-local');
		assert.equal(env1.sessionStorage.getItem('k'), 'a-session');
		assert.equal(env2.localStorage.getItem('k'), null);
		assert.equal(env2.sessionStorage.getItem('k'), null);

		env1.cookieJar.setCookie('tok=123', env1.location.toURL(), true);
		assert.equal(
			env1.cookieJar.getCookieHeader(env1.location.toURL()),
			'tok=123',
		);
		assert.equal(env2.cookieJar.getCookieHeader(env2.location.toURL()), '');

		assert.equal(env1.location.origin, 'https://site-a.example');
		assert.equal(env2.location.origin, 'https://site-b.example');
	} finally {
		await cleanup();
	}
});
