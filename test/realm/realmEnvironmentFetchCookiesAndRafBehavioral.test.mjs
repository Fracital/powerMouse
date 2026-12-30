import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w388-beh-'));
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

test('RealmEnvironment fetch attaches Cookie header and stores Set-Cookie response headers', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const seenHeaders = [];
		const env = new mod.RealmEnvironment({
			url: 'https://fc.example/app',
			network: {
				fetch: async (_url, init) => {
					seenHeaders.push(new Headers(init?.headers).get('cookie'));
					const headers = new Headers();
					headers.append('set-cookie', 'srv=secret; HttpOnly; Path=/');
					headers.append('set-cookie', 'pub=hello; Path=/');
					return new Response('ok', { headers });
				},
			},
		});

		env.setDocumentCookie('cli=1');
		const res = await env.fetch('/step1');
		assert.equal(await res.text(), 'ok');
		assert.equal(seenHeaders[0], 'cli=1');

		// script sees pub but not HttpOnly srv
		assert.equal(env.getDocumentCookie(), 'cli=1; pub=hello');

		// next fetch sends all three cookies including HttpOnly srv
		await env.fetch('/step2');
		assert.equal(seenHeaders[1], 'cli=1; srv=secret; pub=hello');
	} finally {
		await cleanup();
	}
});

test('RealmEnvironment clearInterval and cancelAnimationFrame prevent callbacks', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const env = new mod.RealmEnvironment({ url: 'https://timer.example/' });
		let intervalHits = 0;
		const iid = env.setInterval(() => {
			intervalHits++;
		}, 10);
		env.clearInterval(iid);

		let rafHits = 0;
		const rid = env.requestAnimationFrame(() => {
			rafHits++;
		});
		env.cancelAnimationFrame(rid);

		await new Promise((r) => setTimeout(r, 35));
		assert.equal(intervalHits, 0);
		assert.equal(rafHits, 0);
		env.dispose();
	} finally {
		await cleanup();
	}
});
