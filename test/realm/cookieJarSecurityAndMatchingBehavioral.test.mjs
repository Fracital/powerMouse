import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadEnv() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w355-beh-'));
	const out = path.join(dir, 'env.mjs');
	await build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const env = await import(pathToFileURL(out).href);
	return {
		env,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCookieJar HttpOnly and Secure isolation guards', async () => {
	const { env, cleanup } = await loadEnv();
	try {
		const jar = new env.VirtualCookieJar();
		const httpsUrl = new URL('https://app.example/page');
		const httpUrl = new URL('http://app.example/page');

		// scripts cannot set HttpOnly
		jar.setCookie('jsHttp=1; HttpOnly', httpsUrl, false);
		assert.equal(jar.getCookieHeader(httpsUrl, true), 'jsHttp=1');
		assert.equal(jar.getCookieHeader(httpsUrl, false), 'jsHttp=1');

		// HTTP response can set HttpOnly; scripts cannot see or overwrite it
		jar.setCookie('sid=secret; HttpOnly; Secure', httpsUrl, true);
		assert.equal(jar.getCookieHeader(httpsUrl, false), 'jsHttp=1');
		assert.match(jar.getCookieHeader(httpsUrl, true), /sid=secret/);
		assert.doesNotMatch(jar.getCookieHeader(httpUrl, true), /sid=secret/);

		jar.setCookie('sid=tampered', httpsUrl, false);
		assert.match(jar.getCookieHeader(httpsUrl, true), /sid=secret/);

		// non-HTTPS cannot set Secure or overwrite Secure
		jar.setCookie('sec=bad; Secure', httpUrl, true);
		assert.doesNotMatch(jar.getCookieHeader(httpsUrl, true), /sec=bad/);
		jar.setCookie('sid=downgrade', httpUrl, true);
		assert.match(jar.getCookieHeader(httpsUrl, true), /sid=secret/);
	} finally {
		await cleanup();
	}
});

test('VirtualCookieJar domain/path matching, Max-Age deletion, list copy, and clear', async () => {
	const { env, cleanup } = await loadEnv();
	try {
		const jar = new env.VirtualCookieJar();
		const url = new URL('https://sub.example.com/app/home');

		// public suffix and foreign domains rejected
		jar.setCookie('bad1=1; Domain=co.uk', new URL('https://foo.co.uk/'), true);
		jar.setCookie('bad2=1; Domain=other.com', url, true);
		assert.equal(jar.size, 0);

		jar.setCookie('d=1; Domain=.example.com; Path=/app', url, true);
		assert.equal(
			jar.getCookieHeader(new URL('https://a.example.com/app')),
			'd=1',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://a.example.com/app/sub')),
			'd=1',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://a.example.com/apple')),
			'',
		);
		assert.equal(
			jar.getCookieHeader(new URL('https://evilexample.com/app')),
			'',
		);

		// list() returns defensive copies
		const snap = jar.list();
		snap[0].value = 'mutated';
		assert.equal(jar.list()[0].value, '1');

		// Max-Age=0 deletes cookie
		jar.setCookie(
			'd=gone; Domain=example.com; Path=/app; Max-Age=0',
			url,
			true,
		);
		assert.equal(jar.size, 0);

		jar.setCookie('keep=yes', url, true);
		assert.equal(jar.size, 1);
		jar.clear();
		assert.equal(jar.size, 0);
	} finally {
		await cleanup();
	}
});
