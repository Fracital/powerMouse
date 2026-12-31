import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w444-beh-'));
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

test('RealmEnvironment fetch enforces connect-src CSP, propagates cookies, and rejects after dispose', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const seen = [];
		const env = new mod.RealmEnvironment({
			url: 'https://app.example/',
			csp: "connect-src 'self'",
			network: {
				fetch: async (url, init) => {
					const hdr = new Headers(init?.headers).get('cookie');
					seen.push({ url: String(url), cookie: hdr });
					return new Response('ok', {
						status: 200,
						headers: { 'set-cookie': 'resp=yes; Path=/' },
					});
				},
			},
		});

		env.cookieJar.setCookie('req=1; Path=/', new URL('https://app.example/'));
		const res = await env.fetch('/api/ping');
		assert.equal(res.status, 200);
		assert.equal(await res.text(), 'ok');
		assert.equal(seen.length, 1);
		assert.ok(seen[0].cookie.includes('req=1'));
		assert.ok(
			env.cookieJar
				.getCookieHeader(new URL('https://app.example/'))
				.includes('resp=yes'),
		);

		await assert.rejects(
			() => env.fetch('https://blocked.example/data'),
			/Blocked by virtual CSP/,
		);

		env.dispose();
		await assert.rejects(() => env.fetch('/after'), /disposed/);
	} finally {
		await cleanup();
	}
});
