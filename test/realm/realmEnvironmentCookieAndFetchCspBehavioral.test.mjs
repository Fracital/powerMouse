import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w386-beh-'));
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

test('RealmEnvironment document cookie helpers hide HttpOnly and ignore disposed writes', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const env = new mod.RealmEnvironment({
			url: 'https://doc.example/home',
		});
		env.cookieJar.setCookie('sid=hidden; HttpOnly', env.location.toURL(), true);
		env.setDocumentCookie('vis=shown');
		assert.equal(env.getDocumentCookie(), 'vis=shown');
		assert.match(
			env.cookieJar.getCookieHeader(env.location.toURL()),
			/sid=hidden/,
		);

		env.dispose();
		env.setDocumentCookie('after=dispose');
		assert.equal(env.getDocumentCookie(), 'vis=shown');
	} finally {
		await cleanup();
	}
});

test('RealmEnvironment fetch enforces connect-src CSP and rejects after dispose', async () => {
	const { mod, cleanup } = await loadEnv();
	try {
		const violations = [];
		let networkCalls = 0;
		const env = new mod.RealmEnvironment({
			url: 'https://app.example/page',
			csp: "connect-src 'self'",
			onCSPViolation: (ev) => violations.push(ev),
			network: {
				fetch: async () => {
					networkCalls++;
					return new Response('ok');
				},
			},
		});

		await assert.rejects(
			() => env.fetch('https://blocked.example/api'),
			TypeError,
		);
		assert.equal(networkCalls, 0);
		assert.equal(violations.length, 1);
		assert.equal(violations[0].directive, 'connect-src');

		const res = await env.fetch('/api/ok');
		assert.equal(await res.text(), 'ok');
		assert.equal(networkCalls, 1);

		env.dispose();
		await assert.rejects(() => env.fetch('/api/ok'), TypeError);
	} finally {
		await cleanup();
	}
});
