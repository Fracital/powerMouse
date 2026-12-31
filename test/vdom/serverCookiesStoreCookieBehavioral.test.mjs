import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookiesModule() {
	const outDir = join(
		tmpdir(),
		`stomp-store-cookie-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'cookies.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Cookies.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

const suffix = (host) => {
	const parts = host.split('.');
	return parts.length >= 1 ? parts[parts.length - 1] : null;
};

test('server Cookies: storeCookie enforces security, expiry clamping, domain, path, and __Host- prefix', async () => {
	const { mod, cleanup } = await loadCookiesModule();
	try {
		const now = 1_700_000_000_000;
		const httpsUrl = new URL('https://app.example.com/dir/page');
		const httpUrl = new URL('http://app.example.com/dir/page');

		const base = {
			name: 'sid',
			value: 'abc',
			domain: null,
			path: '/',
			sameSite: 'lax',
			partitioned: false,
			expires: now + 1000,
		};

		// valid host-only cookie
		const ok = mod.storeCookie(base, httpsUrl, suffix, now);
		assert.ok(ok);
		assert.equal(ok.domain, 'app.example.com');
		assert.equal(ok.hostOnly, true);
		assert.equal(ok.secure, true);
		assert.equal(ok.httpOnly, false);

		// insecure URL refused
		assert.equal(mod.storeCookie(base, httpUrl, suffix, now), null);

		// non-finite expiry refused; far-future expiry clamped to 400 days
		assert.equal(
			mod.storeCookie({ ...base, expires: Number.NaN }, httpsUrl, suffix, now),
			null,
		);
		const clamped = mod.storeCookie(
			{ ...base, expires: now + 900 * 24 * 60 * 60 * 1000 },
			httpsUrl,
			suffix,
			now,
		);
		assert.equal(clamped.expires, now + 400 * 24 * 60 * 60 * 1000);

		// empty name+value refused unless deleting
		assert.equal(
			mod.storeCookie({ ...base, name: '', value: '' }, httpsUrl, suffix, now),
			null,
		);
		assert.ok(
			mod.storeCookie(
				{ ...base, name: '', value: '', expires: now - 1 },
				httpsUrl,
				suffix,
				now,
			),
		);

		// invalid name, path, semicolon, oversize
		assert.equal(
			mod.storeCookie({ ...base, name: 'a=b' }, httpsUrl, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, value: 'a;b' }, httpsUrl, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, path: 'relative' }, httpsUrl, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie(
				{ ...base, value: 'x'.repeat(4096) },
				httpsUrl,
				suffix,
				now,
			),
			null,
		);

		// domain validation: leading dot, public suffix, foreign host rejected; parent allowed
		assert.equal(
			mod.storeCookie(
				{ ...base, domain: '.example.com' },
				httpsUrl,
				suffix,
				now,
			),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, domain: 'com' }, httpsUrl, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, domain: 'other.org' }, httpsUrl, suffix, now),
			null,
		);
		const parentDom = mod.storeCookie(
			{ ...base, domain: 'example.com' },
			httpsUrl,
			suffix,
			now,
		);
		assert.equal(parentDom.domain, 'example.com');
		assert.equal(parentDom.hostOnly, false);

		// __Host- prefix requires hostOnly and path '/'
		assert.equal(
			mod.storeCookie(
				{ ...base, name: '__Host-tok', domain: 'example.com' },
				httpsUrl,
				suffix,
				now,
			),
			null,
		);
		assert.equal(
			mod.storeCookie(
				{ ...base, name: '__Host-tok', path: '/sub' },
				httpsUrl,
				suffix,
				now,
			),
			null,
		);
		assert.ok(
			mod.storeCookie({ ...base, name: '__Host-tok' }, httpsUrl, suffix, now),
		);
	} finally {
		cleanup();
	}
});
