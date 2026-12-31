import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadCookies() {
	const outDir = join(
		tmpdir(),
		`stomp-cookies-store-edges-test-${process.pid}-${Date.now()}`,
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

test('server Cookies: storeCookie rejects invalid writes and normalizes valid ones', async () => {
	const { mod, cleanup } = await loadCookies();
	try {
		const url = new URL('https://sub.example.com/app');
		const httpUrl = new URL('http://sub.example.com/app');
		const now = Date.parse('2026-01-01T00:00:00Z');
		const base = {
			name: 'k',
			value: 'v',
			domain: null,
			path: '/',
			expires: null,
			sameSite: 'lax',
		};

		// null write / insecure URL
		assert.equal(mod.storeCookie(null, url, suffix, now), null);
		assert.equal(mod.storeCookie(base, httpUrl, suffix, now), null);

		// Non-finite expires rejected; huge expires clamped
		assert.equal(
			mod.storeCookie({ ...base, expires: NaN }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, expires: Infinity }, url, suffix, now),
			null,
		);
		const clamped = mod.storeCookie(
			{ ...base, expires: now + 9999 * 86_400_000 },
			url,
			suffix,
			now,
		);
		assert.equal(clamped?.expires, now + 400 * 86_400_000);

		// Empty name + value only allowed when deleting (expires <= now)
		assert.equal(
			mod.storeCookie({ ...base, name: '', value: '' }, url, suffix, now),
			null,
		);
		assert.ok(
			mod.storeCookie(
				{ ...base, name: '', value: '', expires: now - 1 },
				url,
				suffix,
				now,
			),
		);

		// Bad name/value/path
		assert.equal(
			mod.storeCookie({ ...base, name: 'a=b' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, value: 'a;b' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, path: 'rel' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, sameSite: 'bogus' }, url, suffix, now),
			null,
		);

		// Domain rules: no leading dot, no public suffix, must match host
		assert.equal(
			mod.storeCookie({ ...base, domain: '.example.com' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, domain: 'com' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, domain: 'other.com' }, url, suffix, now),
			null,
		);
		const domOk = mod.storeCookie(
			{ ...base, domain: 'EXAMPLE.COM' },
			url,
			suffix,
			now,
		);
		assert.equal(domOk?.domain, 'example.com');
		assert.equal(domOk?.hostOnly, false);

		// __Host- and __Http- / __Host-Http- prefixes
		assert.equal(
			mod.storeCookie(
				{ ...base, name: '__Host-a', domain: 'example.com' },
				url,
				suffix,
				now,
			),
			null,
		);
		assert.equal(
			mod.storeCookie(
				{ ...base, name: '__Host-a', path: '/sub' },
				url,
				suffix,
				now,
			),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, name: '__Http-a' }, url, suffix, now),
			null,
		);
		assert.equal(
			mod.storeCookie({ ...base, name: '__Host-Http-a' }, url, suffix, now),
			null,
		);

		// partitionKey requires sameSite === 'none'
		assert.equal(
			mod.storeCookie(base, url, suffix, now, 'https://top.example'),
			null,
		);
		const partOk = mod.storeCookie(
			{ ...base, sameSite: 'none', partitioned: true },
			url,
			suffix,
			now,
			'https://top.example',
		);
		assert.equal(partOk?.partitioned, true);
		assert.equal(partOk?.partitionKey, 'https://top.example');
		assert.equal(partOk?.secure, true);
		assert.equal(partOk?.httpOnly, false);
	} finally {
		cleanup();
	}
});
