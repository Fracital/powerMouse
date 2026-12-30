import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-env-crypto-beh-'));
	const envOut = path.join(dir, 'env.mjs');
	const scOut = path.join(dir, 'sc.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/environment.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: envOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: scOut,
			logLevel: 'silent',
		}),
	]);
	const [env, sc] = await Promise.all([
		import(pathToFileURL(envOut).href),
		import(pathToFileURL(scOut).href),
	]);
	return {
		env,
		sc,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualCookieJar enforces HttpOnly, Secure, domain/path matching, and Max-Age/Expires rules', async () => {
	const { env, cleanup } = await loadModules();
	try {
		const jar = new env.VirtualCookieJar();
		const httpsUrl = new URL('https://sub.example.com/app/page');
		const httpUrl = new URL('http://sub.example.com/app/page');

		// HttpOnly set from HTTP cannot be read or overwritten by document.cookie
		jar.setCookie('tok=secret; HttpOnly; Secure; Path=/app', httpsUrl, true);
		assert.equal(jar.getCookieHeader(httpsUrl, true), 'tok=secret');
		assert.equal(jar.getCookieHeader(httpsUrl, false), '');
		assert.equal(jar.getCookieHeader(httpUrl, true), '');
		jar.setCookie('tok=evil; Path=/app', httpsUrl, false);
		assert.equal(jar.getCookieHeader(httpsUrl, true), 'tok=secret');

		// Path mismatch is excluded
		assert.equal(
			jar.getCookieHeader(new URL('https://sub.example.com/other'), true),
			'',
		);

		// Non-HTTPS cannot set Secure cookie
		jar.setCookie('sec=1; Secure', httpUrl, true);
		assert.equal(jar.getCookieHeader(httpUrl, true), '');

		// Empty Max-Age= ignored; Max-Age=0 deletes; overflowing Max-Age=1e308 clamped
		jar.setCookie('keep=yes; Max-Age=', httpsUrl, true);
		assert.match(jar.getCookieHeader(httpsUrl, false), /keep=yes/);
		jar.setCookie('huge=yes; Max-Age=1e308', httpsUrl, true);
		const huge = jar.list().find((c) => c.name === 'huge');
		assert.equal(huge?.expires, 8.64e15);
		jar.setCookie('keep=yes; Max-Age=0', httpsUrl, true);
		assert.doesNotMatch(jar.getCookieHeader(httpsUrl, false), /keep=yes/);

		// Domain attribute scopes across subdomains, rejects unrelated domain
		jar.setCookie('shared=1; Domain=example.com', httpsUrl, true);
		assert.match(
			jar.getCookieHeader(new URL('https://other.example.com/'), true),
			/shared=1/,
		);
		jar.setCookie('bad=1; Domain=evil.test', httpsUrl, true);
		assert.equal(
			jar.list().find((c) => c.name === 'bad'),
			undefined,
		);
	} finally {
		await cleanup();
	}
});

test('RealmEnvironment CSP checker enforces directives and ignores prototype keys', async () => {
	const { env, cleanup } = await loadModules();
	try {
		const violations = [];
		const realmEnv = new env.RealmEnvironment({
			url: 'https://app.example.com/',
			csp: "default-src 'self'; script-src 'self' https://cdn.example.com",
			onCSPViolation: (e) => violations.push(e),
		});
		try {
			assert.equal(
				realmEnv.checkCSP({
					directive: 'script-src-elem',
					url: 'https://cdn.example.com/lib.js',
				}),
				true,
			);
			assert.equal(
				realmEnv.checkCSP({
					directive: 'script-src-elem',
					url: 'https://evil.test/x.js',
				}),
				false,
			);
			assert.equal(violations.length, 1);
			assert.equal(violations[0].directive, 'script-src-elem');
			// Prototype key does not resolve to Object.prototype.toString
			assert.equal(
				realmEnv.checkCSP({
					directive: 'toString',
					url: 'https://evil.test/x.js',
				}),
				false,
			);
		} finally {
			realmEnv.dispose();
		}
	} finally {
		await cleanup();
	}
});

test('VirtualSubtleCrypto digest, HMAC sign/verify, and own __proto__ algorithm safety', async () => {
	const { sc, cleanup } = await loadModules();
	try {
		const subtle = new sc.VirtualSubtleCrypto();
		const data = new TextEncoder().encode('hello world');

		const hash = await subtle.digest('SHA-256', data);
		assert.equal(hash.byteLength, 32);

		const algo = { name: 'HMAC', hash: 'SHA-256' };
		Object.defineProperty(algo, '__proto__', {
			value: { polluted: true },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const key = await subtle.generateKey(algo, true, ['sign', 'verify']);
		assert.equal(key instanceof sc.VirtualCryptoKey, true);
		assert.equal(key.extractable, true);

		const sig = await subtle.sign('HMAC', key, data);
		assert.equal(await subtle.verify('HMAC', key, sig, data), true);
		const tampered = new Uint8Array(data);
		tampered[0] ^= 1;
		assert.equal(await subtle.verify('HMAC', key, sig, tampered), false);
		assert.equal({}.polluted, undefined);
	} finally {
		await cleanup();
	}
});
