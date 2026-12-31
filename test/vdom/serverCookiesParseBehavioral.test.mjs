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
		`stomp-cookies-parse-test-${process.pid}-${Date.now()}`,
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

test('server Cookies: parseCookie prefixes, Max-Age, SameSite, CTLs, and UTF-8 bytes', async () => {
	const { mod, cleanup } = await loadCookies();
	try {
		const httpsUrl = new URL('https://sub.example.com/dir/page');
		const httpUrl = new URL('http://sub.example.com/dir/page');
		const now = Date.parse('2026-01-01T00:00:00Z');

		// null options safe
		const basic = mod.parseCookie('a=1', httpsUrl, suffix, null);
		assert.equal(basic?.name, 'a');
		assert.equal(basic?.value, '1');
		assert.equal(basic?.hostOnly, true);
		assert.equal(basic?.path, '/dir');

		// CR/LF truncates HTTP cookie value; NUL becomes space; CTL drops cookie
		const crlf = mod.parseCookie('k=val\r\nignored=1', httpsUrl, suffix, {
			now,
		});
		assert.equal(crlf?.value, 'val');
		const nul = mod.parseCookie('k=a\0b', httpsUrl, suffix, { now });
		assert.equal(nul?.value, 'a b');
		assert.equal(mod.parseCookie('k=a\x01b', httpsUrl, suffix, { now }), null);

		// Invalid UTF-8 bytes set bytes flag; valid UTF-8 decodes
		const bin = mod.parseCookie('b=\xff', httpsUrl, suffix, { now });
		assert.equal(bin?.bytes, true);
		const utf = mod.parseCookie('u=\xc3\xa9', httpsUrl, suffix, { now });
		assert.equal(utf?.value, 'é');
		assert.equal(utf?.bytes, undefined);

		// __Secure- and __Host- prefix enforcement
		assert.equal(
			mod.parseCookie('__Secure-s=1', httpsUrl, suffix, { now }),
			null,
		);
		assert.equal(
			mod.parseCookie('__Secure-s=1; Secure', httpUrl, suffix, { now }),
			null,
		);
		assert.ok(
			mod.parseCookie('__Secure-s=1; Secure', httpsUrl, suffix, { now }),
		);
		assert.equal(
			mod.parseCookie(
				'__Host-h=1; Secure; Path=/; Domain=example.com',
				httpsUrl,
				suffix,
				{ now },
			),
			null,
		);
		assert.equal(
			mod.parseCookie('__Host-h=1; Secure; Path=/dir', httpsUrl, suffix, {
				now,
			}),
			null,
		);
		const hostOk = mod.parseCookie(
			'__Host-h=1; Secure; Path=/',
			httpsUrl,
			suffix,
			{ now },
		);
		assert.equal(hostOk?.hostOnly, true);
		assert.equal(hostOk?.path, '/');

		// Max-Age overrides Expires; Max-Age=0 expires immediately
		const maxAge = mod.parseCookie(
			'm=1; Expires=Wed, 21 Oct 2030 07:28:00 GMT; Max-Age=60',
			httpsUrl,
			suffix,
			{ now },
		);
		assert.equal(maxAge?.expires, now + 60_000);
		const del = mod.parseCookie('m=1; Max-Age=0', httpsUrl, suffix, { now });
		assert.equal((del?.expires ?? Infinity) <= now, true);

		// SameSite=None requires Secure
		assert.equal(
			mod.parseCookie('n=1; SameSite=None', httpsUrl, suffix, { now }),
			null,
		);
		const noneOk = mod.parseCookie(
			'n=1; SameSite=None; Secure',
			httpsUrl,
			suffix,
			{ now },
		);
		assert.equal(noneOk?.sameSite, 'none');

		// script source drops HttpOnly cookies
		assert.equal(
			mod.parseCookie('h=1; HttpOnly', httpsUrl, suffix, {
				source: 'script',
				now,
			}),
			null,
		);
	} finally {
		cleanup();
	}
});
