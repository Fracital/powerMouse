import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				parseCookie,
				storeCookie,
				cookieMatches,
				forScript,
				compareCookies,
				defaultPath,
				domainMatches,
				pathMatches,
			} from './src/server/Cookies.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	parseCookie,
	storeCookie,
	cookieMatches,
	forScript,
	compareCookies,
	defaultPath,
	domainMatches,
	pathMatches,
} = mod;

const publicSuffix = (host) => (host === 'com' ? 'com' : null);

describe('src/server/Cookies.ts parsing, matching, and replacement', () => {
	test('parses Domain, Path, Secure, HttpOnly, SameSite, Max-Age, and Expires', () => {
		const url = new URL('https://sub.example.com/app/page');
		const now = Date.UTC(2027, 0, 1, 0, 0, 0);

		const parsed = parseCookie(
			'sid=abc123; Domain=example.com; Path=/app; Secure; HttpOnly; SameSite=Strict; Max-Age=60',
			url,
			publicSuffix,
			{ now, source: 'http' },
		);
		assert.ok(parsed);
		assert.equal(parsed.name, 'sid');
		assert.equal(parsed.value, 'abc123');
		assert.equal(parsed.domain, 'example.com');
		assert.equal(parsed.path, '/app');
		assert.equal(parsed.secure, true);
		assert.equal(parsed.httpOnly, true);
		assert.equal(parsed.sameSite, 'strict');
		assert.equal(parsed.expires, now + 60_000);

		// Expires is used when Max-Age is absent; Max-Age=0 expires immediately.
		const exp = parseCookie(
			'tok=xyz; Expires=Fri, 01 Jan 2027 00:02:00 GMT; SameSite=Lax',
			url,
			publicSuffix,
			{ now, source: 'http' },
		);
		assert.ok(exp);
		assert.equal(exp.expires, now + 120_000);
		assert.equal(exp.sameSite, 'lax');

		const dead = parseCookie('tok=old; Max-Age=0', url, publicSuffix, {
			now,
			source: 'http',
		});
		assert.ok(dead);
		assert.ok(dead.expires !== undefined && dead.expires <= now);

		// Public suffix Domain attribute is rejected.
		assert.equal(
			parseCookie('bad=1; Domain=com', url, publicSuffix, {
				now,
				source: 'http',
			}),
			null,
		);
	});

	test('matches domain, path, secure, and script HttpOnly filtering', () => {
		const now = Date.UTC(2027, 0, 1, 0, 0, 0);
		const url = new URL('https://sub.example.com/app/item');
		const httpUrl = new URL('http://sub.example.com/app/item');
		const otherPathUrl = new URL('https://sub.example.com/other');

		assert.equal(defaultPath('/app/item'), '/app');
		assert.equal(domainMatches('sub.example.com', 'example.com'), true);
		assert.equal(domainMatches('evil-example.com', 'example.com'), false);
		assert.equal(pathMatches('/app/item', '/app'), true);
		assert.equal(pathMatches('/apple', '/app'), false);

		const secureCookie = parseCookie(
			'auth=1; Domain=example.com; Path=/app; Secure; HttpOnly',
			url,
			publicSuffix,
			{ now, source: 'http' },
		);
		assert.ok(secureCookie);
		assert.equal(cookieMatches(secureCookie, url, now), true);
		assert.equal(cookieMatches(secureCookie, httpUrl, now), false);
		assert.equal(cookieMatches(secureCookie, otherPathUrl, now), false);

		const visible = parseCookie('theme=dark; Path=/', url, publicSuffix, {
			now,
			source: 'http',
		});
		assert.ok(visible);
		assert.deepEqual(forScript([secureCookie, visible]), [visible]);
	});

	test('compareCookies orders longer paths first and storeCookie validates Cookie Store writes', () => {
		const now = Date.UTC(2027, 0, 1, 0, 0, 0);
		const url = new URL('https://example.com/app/page');

		const c1 = parseCookie('a=1; Path=/', url, publicSuffix, {
			now,
			source: 'http',
		});
		const c2 = parseCookie('b=2; Path=/app', url, publicSuffix, {
			now: now + 10,
			source: 'http',
		});
		assert.ok(c1 && c2);
		const ordered = [c1, c2].sort(compareCookies);
		assert.equal(ordered[0].name, 'b');
		assert.equal(ordered[1].name, 'a');

		const stored = storeCookie(
			{
				name: 'pref',
				value: 'compact',
				domain: null,
				path: '/app',
				expires: now + 60_000,
				sameSite: 'lax',
			},
			url,
			publicSuffix,
			now,
		);
		assert.ok(stored);
		assert.equal(stored.name, 'pref');
		assert.equal(stored.value, 'compact');
		assert.equal(stored.path, '/app');
		assert.equal(stored.hostOnly, true);
		assert.equal(stored.secure, true);

		assert.equal(
			storeCookie(
				{
					name: 'pref',
					value: 'compact',
					domain: null,
					path: '/app',
					expires: now + 60_000,
					sameSite: 'lax',
				},
				new URL('http://example.com/app/page'),
				publicSuffix,
				now,
			),
			null,
		);
	});
});
