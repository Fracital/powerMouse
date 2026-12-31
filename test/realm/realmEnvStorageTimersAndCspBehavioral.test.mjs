import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w441-beh-'));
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

test('RealmEnvironment isolates storage, cookieJar, and cancels timers on dispose', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const env = new mod.RealmEnvironment({
			url: 'https://app.example/home?tab=1',
			csp: "default-src 'self'; script-src-elem 'self' https://cdn.example;",
		});

		assert.equal(env.location.origin, 'https://app.example');
		assert.equal(env.location.pathname, '/home');
		assert.equal(env.location.search, '?tab=1');

		env.localStorage.setItem('theme', 'dark');
		env.sessionStorage.setItem('step', '2');
		assert.equal(env.localStorage.getItem('theme'), 'dark');
		assert.equal(env.sessionStorage.getItem('step'), '2');

		const u = new URL('https://app.example/');
		env.cookieJar.setCookie('sid=abc; Path=/', u);
		assert.ok(env.cookieJar.getCookieHeader(u).includes('sid=abc'));

		assert.equal(
			env.checkCSP({
				directive: 'script-src-elem',
				url: 'https://cdn.example/a.js',
			}),
			true,
		);
		assert.equal(
			env.checkCSP({
				directive: 'script-src-elem',
				url: 'https://evil.example/a.js',
			}),
			false,
		);

		let fired = false;
		env.setTimeout(() => {
			fired = true;
		}, 20);
		env.dispose();

		await new Promise((r) => setTimeout(r, 40));
		assert.equal(fired, false);
	} finally {
		await cleanup();
	}
});
