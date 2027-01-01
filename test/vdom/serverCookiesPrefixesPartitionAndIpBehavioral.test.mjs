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
				isIP,
				isSecureURL,
				malformedPart,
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
	isIP,
	isSecureURL,
	malformedPart,
} = mod;

const publicSuffix = (host) => (host === 'com' ? 'com' : null);

describe('src/server/Cookies.ts prefix, partition, IP, and SameSite edge cases', () => {
	test('enforces __Secure- and __Host- cookie prefix rules', () => {
		const now = Date.UTC(2027, 0, 1, 0, 0, 0);
		const httpsUrl = new URL('https://sub.example.com/app/page');
		const httpUrl = new URL('http://sub.example.com/app/page');

		// __Secure- requires Secure and HTTPS origin.
		assert.equal(
			parseCookie('__Secure-s=1; Path=/', httpsUrl, publicSuffix, { now }),
			null,
		);
		assert.equal(
			parseCookie('__Secure-s=1; Secure; Path=/', httpUrl, publicSuffix, {
				now,
			}),
			null,
		);
		assert.ok(
			parseCookie('__Secure-s=1; Secure; Path=/', httpsUrl, publicSuffix, {
				now,
			}),
		);

		// __Host- requires Secure, Path=/, and no Domain attribute.
		assert.equal(
			parseCookie('__Host-h=1; Secure; Path=/app', httpsUrl, publicSuffix, {
				now,
			}),
			null,
		);
		assert.equal(
			parseCookie(
				'__Host-h=1; Secure; Path=/; Domain=example.com',
				httpsUrl,
				publicSuffix,
				{ now },
			),
			null,
		);
		const hostCookie = parseCookie(
			'__Host-h=1; Secure; Path=/',
			httpsUrl,
			publicSuffix,
			{ now },
		);
		assert.ok(hostCookie);
		assert.equal(hostCookie.hostOnly, true);
		assert.equal(hostCookie.path, '/');

		// storeCookie rejects __Host- with domain or non-root path.
		assert.equal(
			storeCookie(
				{
					name: '__Host-h',
					value: '1',
					domain: null,
					path: '/sub',
					expires: now + 60_000,
					sameSite: 'lax',
				},
				httpsUrl,
				publicSuffix,
				now,
			),
			null,
		);
	});

	test('enforces isIP, isSecureURL, malformedPart, and Partitioned CHIPS rules', () => {
		assert.equal(isIP('127.0.0.1'), true);
		assert.equal(isIP('[::1]'), true);
		assert.equal(isIP('example.com'), false);

		assert.equal(isSecureURL(new URL('https://example.com/')), true);
		assert.equal(isSecureURL(new URL('http://localhost/')), true);
		assert.equal(isSecureURL(new URL('http://127.0.0.1/')), true);
		assert.equal(isSecureURL(new URL('http://example.com/')), false);

		assert.equal(malformedPart('a;b'), true);
		assert.equal(malformedPart('a\tb'), true);
		assert.equal(malformedPart('a\x00b'), true);
		assert.equal(malformedPart('normal_value-1'), false);

		const now = Date.UTC(2027, 0, 1, 0, 0, 0);
		const httpsUrl = new URL('https://sub.example.com/a');
		const partitioned = parseCookie(
			'p=1; Secure; SameSite=None; Partitioned',
			httpsUrl,
			publicSuffix,
			{ now, partitionKey: 'https://top.example' },
		);
		assert.ok(partitioned);
		assert.equal(partitioned.partitioned, true);
		assert.equal(partitioned.partitionKey, 'https://top.example');
		assert.equal(
			cookieMatches(partitioned, httpsUrl, {
				site: 'cross-site',
				partitionKey: 'https://top.example',
			}),
			true,
		);
		assert.equal(
			cookieMatches(partitioned, httpsUrl, {
				site: 'cross-site',
				partitionKey: 'https://other.example',
			}),
			false,
		);
	});
});
