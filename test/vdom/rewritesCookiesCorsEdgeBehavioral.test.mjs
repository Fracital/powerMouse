import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const rewritesMod = await loadTsModule('src/server/rewrites.ts');
const cookiesMod = await loadTsModule('src/server/Cookies.ts');
const corsMod = await loadTsModule('src/server/cors.ts');

test('rewrites exports null-body statusEmpty and pure body/mime/refresh helpers', () => {
	assert.deepEqual(rewritesMod.statusEmpty, [101, 204, 205, 304]);

	assert.equal(rewritesMod.bodyLength('hello'), 5);
	// 2-byte, 3-byte, and 4-byte UTF-8 sequences + lone surrogate (3 bytes U+FFFD)
	assert.equal(rewritesMod.bodyLength('é'), 2);
	assert.equal(rewritesMod.bodyLength('中'), 3);
	assert.equal(rewritesMod.bodyLength('😀'), 4);
	assert.equal(rewritesMod.bodyLength('\ud800'), 3);
	assert.equal(rewritesMod.bodyLength(new Uint8Array(7)), 7);
	assert.equal(rewritesMod.bodyLength(new ArrayBuffer(12)), 12);
	assert.equal(rewritesMod.bodyLength(new Blob(['abc'])), 3);
	assert.equal(rewritesMod.bodyLength(new ReadableStream()), null);

	assert.equal(rewritesMod.getMime(' Text/HTML ; charset=utf-8'), 'text/html');
	assert.equal(
		rewritesMod.getMime('APPLICATION/JAVASCRIPT'),
		'application/javascript',
	);
	assert.equal(rewritesMod.getMime(''), '');

	const withDoc = rewritesMod.withRefreshMeta(
		'<!DOCTYPE html><html><head></head></html>',
		'0;url="https://example.com/?a=1&b=<2>"',
	);
	assert.ok(
		withDoc.startsWith(
			'<!DOCTYPE html><meta http-equiv="refresh" content="0;url=&quot;https://example.com/?a=1&amp;b=&lt;2>&quot;"><html>',
		),
	);

	const noDoc = rewritesMod.withRefreshMeta('<p>hi</p>', '5;url=/next');
	assert.equal(
		noDoc,
		'<meta http-equiv="refresh" content="5;url=/next"><p>hi</p>',
	);
});

test('Cookies parseCookie/storeCookie handle prefixes, duplicate names, domain/path, and control chars', () => {
	const url = new URL('https://sub.example.com/app/page');
	const publicSuffix = (host) =>
		host === 'com' || host.endsWith('.com') ? 'com' : null;
	const now = 1_700_000_000_000;
	const opts = { source: 'http', now };

	// control character refused
	assert.equal(
		cookiesMod.parseCookie('a=1\x012', url, publicSuffix, opts),
		null,
	);
	// empty name and empty value refused
	assert.equal(cookiesMod.parseCookie(' = ', url, publicSuffix, opts), null);

	// __Host- prefix requires Secure, Path=/, and no Domain attribute
	assert.equal(
		cookiesMod.parseCookie('__Host-id=1; Path=/', url, publicSuffix, opts),
		null,
	);
	assert.equal(
		cookiesMod.parseCookie(
			'__Host-id=1; Secure; Path=/; Domain=example.com',
			url,
			publicSuffix,
			opts,
		),
		null,
	);
	assert.equal(
		cookiesMod.parseCookie(
			'__Host-id=1; Secure; Path=/app',
			url,
			publicSuffix,
			opts,
		),
		null,
	);
	const hostCookie = cookiesMod.parseCookie(
		'__Host-id=ok; Secure; Path=/',
		url,
		publicSuffix,
		opts,
	);
	assert.ok(hostCookie && hostCookie.hostOnly && hostCookie.path === '/');

	// __Secure- prefix requires Secure
	assert.equal(
		cookiesMod.parseCookie('__Secure-sid=1; Path=/', url, publicSuffix, opts),
		null,
	);

	// public suffix domain rejected
	assert.equal(
		cookiesMod.parseCookie('a=1; Domain=com', url, publicSuffix, opts),
		null,
	);

	// defaultPath follows RFC 6265 5.1.4
	assert.equal(cookiesMod.defaultPath('/app/page'), '/app');
	assert.equal(cookiesMod.defaultPath('/app'), '/');
	assert.equal(cookiesMod.defaultPath(''), '/');

	// pathMatches respects segment boundary
	assert.equal(cookiesMod.pathMatches('/app/page', '/app'), true);
	assert.equal(cookiesMod.pathMatches('/application', '/app'), false);

	// domainMatches rejects suffix substring without label dot
	assert.equal(
		cookiesMod.domainMatches('sub.example.com', 'example.com'),
		true,
	);
	assert.equal(
		cookiesMod.domainMatches('badexample.com', 'example.com'),
		false,
	);

	// compareCookies orders longer path first, then earlier creation
	const first = cookiesMod.parseCookie(
		'sid=first; Path=/app',
		url,
		publicSuffix,
		{ source: 'http', now },
	);
	const root = cookiesMod.parseCookie('sid=root; Path=/', url, publicSuffix, {
		source: 'http',
		now: now + 20,
	});
	const sorted = [root, first].sort(cookiesMod.compareCookies);
	assert.equal(sorted[0].path, '/app');
	assert.equal(sorted[1].path, '/');

	// Max-Age=0 deletes the cookie by setting expires in the past
	const deleted = cookiesMod.parseCookie(
		'sid=gone; Path=/app; Max-Age=0',
		url,
		publicSuffix,
		{ source: 'http', now: now + 30 },
	);
	assert.ok(deleted && deleted.expires <= now + 30);

	// storeCookie validates Cookie Store API write and rejects non-finite expires
	assert.equal(
		cookiesMod.storeCookie(
			{
				name: 'cs',
				value: 'v',
				domain: null,
				path: '/',
				sameSite: 'lax',
				partitioned: false,
				expires: Number.POSITIVE_INFINITY,
			},
			url,
			publicSuffix,
			now,
		),
		null,
	);
	const stored = cookiesMod.storeCookie(
		{
			name: 'cs',
			value: 'v',
			domain: null,
			path: '/',
			sameSite: 'lax',
			partitioned: false,
			expires: null,
		},
		url,
		publicSuffix,
		now,
	);
	assert.ok(stored && stored.secure && stored.hostOnly && stored.name === 'cs');
});

test('cors unsafeHeaderNames, needsPreflight, corsCheck, and preflightAllows edge cases', () => {
	const bigHeaders = new Headers({
		accept: 'a'.repeat(100),
		'accept-language': 'en-US,' + 'x'.repeat(130),
		'content-language': 'en,' + 'y'.repeat(100),
	});
	// value > 128 chars fails individual safelist check -> unsafe
	const unsafe = corsMod.unsafeHeaderNames(bigHeaders, () => false);
	assert.ok(unsafe.includes('accept-language'));
	assert.equal(corsMod.needsPreflight('GET', unsafe), true);
	assert.equal(corsMod.needsPreflight('DELETE', []), true);
	assert.equal(corsMod.needsPreflight('POST', []), false);

	// corsCheck rejects wildcard with credentials and mismatched origins
	assert.equal(
		corsMod.corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.example',
			true,
		),
		false,
	);
	assert.equal(
		corsMod.corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.example',
			false,
		),
		true,
	);
	assert.equal(
		corsMod.corsCheck(
			new Headers({
				'access-control-allow-origin': 'https://a.example',
				'access-control-allow-credentials': 'true',
			}),
			'https://a.example',
			true,
		),
		true,
	);

	// preflightAllows rejects wildcard method/header when credentials=true
	const targetUrl = 'https://api.example/data';
	const starPreflight = new Response(null, {
		status: 204,
		headers: {
			'access-control-allow-origin': 'https://a.example',
			'access-control-allow-credentials': 'true',
			'access-control-allow-methods': '*',
			'access-control-allow-headers': '*',
		},
	});
	assert.equal(
		corsMod.preflightAllows(
			starPreflight,
			'https://a.example',
			targetUrl,
			true,
			'PUT',
			['x-custom'],
		),
		false,
	);
	assert.equal(
		corsMod.preflightAllows(
			new Response(null, {
				status: 204,
				headers: {
					'access-control-allow-origin': 'https://a.example',
					'access-control-allow-credentials': 'true',
					'access-control-allow-methods': 'PUT, PATCH',
					'access-control-allow-headers': 'X-Custom',
					'access-control-max-age': '60',
				},
			}),
			'https://a.example',
			targetUrl,
			true,
			'PUT',
			['x-custom'],
		),
		true,
	);
	assert.equal(
		corsMod.preflightCached('https://a.example', targetUrl, true, 'PUT', [
			'x-custom',
		]),
		true,
	);
	assert.equal(
		corsMod.preflightCached('https://a.example', targetUrl, true, 'DELETE', [
			'x-custom',
		]),
		false,
	);
});
