import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('server/dnr covers resourceTypeOf, originOf, hostPermissionMatches, webStoreRequest, and headerLines round-trip', async () => {
	const mod = await loadModule('src/server/dnr.ts');

	// resourceTypeOf.
	assert.equal(
		mod.resourceTypeOf({ navigation: true, topLevel: true, destination: '' }),
		'main_frame',
	);
	assert.equal(
		mod.resourceTypeOf({ navigation: true, topLevel: false, destination: '' }),
		'sub_frame',
	);
	assert.equal(mod.resourceTypeOf({ ping: true, destination: '' }), 'ping');
	assert.equal(mod.resourceTypeOf({ destination: 'fencedframe' }), 'sub_frame');
	assert.equal(mod.resourceTypeOf({ destination: 'audioworklet' }), 'script');
	assert.equal(mod.resourceTypeOf({ destination: 'xslt' }), 'stylesheet');
	assert.equal(mod.resourceTypeOf({ destination: 'image' }), 'image');
	assert.equal(mod.resourceTypeOf({ destination: 'font' }), 'font');
	assert.equal(mod.resourceTypeOf({ destination: 'track' }), 'media');
	assert.equal(mod.resourceTypeOf({ destination: 'embed' }), 'object');
	assert.equal(mod.resourceTypeOf({ destination: 'report' }), 'csp_report');
	assert.equal(mod.resourceTypeOf({ destination: 'webbundle' }), 'webbundle');
	assert.equal(mod.resourceTypeOf({ destination: 'websocket' }), 'websocket');
	assert.equal(
		mod.resourceTypeOf({ destination: 'webtransport' }),
		'webtransport',
	);
	assert.equal(mod.resourceTypeOf({ destination: '' }), 'xmlhttprequest');
	assert.equal(mod.resourceTypeOf({ destination: 'empty' }), 'xmlhttprequest');
	assert.equal(mod.resourceTypeOf({ destination: 'unknown' }), 'other');

	// originOf.
	assert.equal(
		mod.originOf('https://example.com/a?b=1'),
		'https://example.com',
	);
	assert.equal(mod.originOf('data:text/html,hi'), null);
	assert.equal(mod.originOf('not a url'), null);

	// hostPermissionMatches.
	assert.equal(
		mod.hostPermissionMatches('<all_urls>', new URL('https://a.test/')),
		true,
	);
	assert.equal(
		mod.hostPermissionMatches('<all_urls>', new URL('wss://a.test/')),
		true,
	);
	assert.equal(
		mod.hostPermissionMatches('<all_urls>', new URL('data:text/plain,x')),
		false,
	);
	assert.equal(
		mod.hostPermissionMatches(
			'*://*.example.com:8443/*',
			new URL('https://sub.example.com/p'),
		),
		true,
	);
	assert.equal(
		mod.hostPermissionMatches(
			'*://*.example.com/*',
			new URL('https://example.com/p'),
		),
		true,
	);
	assert.equal(
		mod.hostPermissionMatches(
			'*://*.example.com/*',
			new URL('wss://a.example.com/ws'),
		),
		true,
	);
	assert.equal(
		mod.hostPermissionMatches(
			'*://*.example.com/*',
			new URL('https://badexample.com/p'),
		),
		false,
	);
	assert.equal(
		mod.hostPermissionMatches('*://*/*', new URL('ftp://example.com/')),
		false,
	);
	assert.equal(
		mod.hostPermissionMatches('not-a-pattern', new URL('https://example.com/')),
		false,
	);

	// webStoreRequest.
	assert.equal(
		mod.webStoreRequest(new URL('https://chromewebstore.google.com/detail/x')),
		true,
	);
	assert.equal(
		mod.webStoreRequest(new URL('https://chrome.google.com/webstore')),
		true,
	);
	assert.equal(
		mod.webStoreRequest(new URL('https://chrome.google.com/webstore/detail/x')),
		true,
	);
	assert.equal(
		mod.webStoreRequest(new URL('https://chrome.google.com/webstore2')),
		false,
	);
	assert.equal(
		mod.webStoreRequest(new URL('https://example.com/webstore')),
		false,
	);

	// headerLinesOf / splitHeaderLines round-trip.
	const headers = new Headers();
	headers.append('x-a', '1');
	headers.append('x-a', '2');
	headers.append('content-type', 'text/plain');
	const lines = mod.headerLinesOf(headers, [['Set-Cookie', 'sid=1']]);
	const split = mod.splitHeaderLines(lines);
	assert.equal(split.headers.get('content-type'), 'text/plain');
	assert.equal(split.headers.get('x-a'), '1, 2');
	assert.deepEqual(split.cookies, [['set-cookie', 'sid=1']]);
});

test('server/cache covers partitionedKey, parseCacheControl, alwaysRevalidated, hasValidator, freshnessLifetime, and credentialsKey', async () => {
	const mod = await loadModule('src/server/cache.ts');

	// partitionedKey encodes sites and URL.
	const k1 = mod.partitionedKey(
		'https://a.test/x?1=2',
		'https://top.test',
		'https://top.test',
	);
	const k2 = mod.partitionedKey(
		'https://a.test/x?1=2',
		'https://top.test',
		'https://frame.test',
	);
	assert.ok(k1.startsWith('https://partition.stomp.invalid/'));
	assert.notEqual(k1, k2);

	// parseCacheControl handles null, empty, quoted commas, escaped quotes, and caching.
	assert.equal(mod.parseCacheControl(null).size, 0);
	assert.equal(mod.parseCacheControl('').size, 0);
	const cc = mod.parseCacheControl(
		'Max-Age=60, no-cache="set-cookie, x-foo", custom="a\\"b"',
	);
	assert.equal(cc.get('max-age'), '60');
	assert.equal(cc.get('no-cache'), 'set-cookie, x-foo');
	assert.equal(cc.get('custom'), 'a\\"b');
	assert.equal(
		mod.parseCacheControl(
			'Max-Age=60, no-cache="set-cookie, x-foo", custom="a\\"b"',
		),
		cc,
	);

	// alwaysRevalidated.
	assert.equal(
		mod.alwaysRevalidated(new Headers({ 'cache-control': 'no-cache' })),
		true,
	);
	assert.equal(
		mod.alwaysRevalidated(
			new Headers({ 'cache-control': 'no-cache="set-cookie"' }),
		),
		false,
	);
	assert.equal(
		mod.alwaysRevalidated(new Headers({ pragma: 'no-cache' })),
		true,
	);
	assert.equal(
		mod.alwaysRevalidated(new Headers({ 'cache-control': 'max-age=60' })),
		false,
	);

	// hasValidator only for 200.
	assert.equal(mod.hasValidator(200, new Headers({ etag: '"1"' })), true);
	assert.equal(
		mod.hasValidator(
			200,
			new Headers({ 'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT' }),
		),
		true,
	);
	assert.equal(mod.hasValidator(301, new Headers({ etag: '"1"' })), false);
	assert.equal(mod.hasValidator(200, new Headers()), false);

	// freshnessLifetime.
	const now = Date.UTC(2026, 0, 1, 0, 0, 0);
	assert.equal(
		mod.freshnessLifetime(
			new Headers({ 'cache-control': 's-maxage=999, max-age=120' }),
			200,
			now,
		),
		120,
	);
	assert.equal(
		mod.freshnessLifetime(new Headers({ expires: 'invalid' }), 200, now),
		0,
	);
	assert.equal(
		mod.freshnessLifetime(
			new Headers({
				date: new Date(now).toUTCString(),
				expires: new Date(now + 45_000).toUTCString(),
			}),
			200,
			now,
		),
		45,
	);
	assert.equal(
		mod.freshnessLifetime(
			new Headers({
				date: new Date(now).toUTCString(),
				'last-modified': new Date(now - 100_000).toUTCString(),
			}),
			200,
			now,
		),
		10,
	);
	assert.equal(mod.freshnessLifetime(new Headers(), 301, now), Infinity);
	assert.equal(mod.freshnessLifetime(new Headers(), 200, now), null);

	// credentialsKey.
	assert.equal(mod.credentialsKey(new Headers()), '');
	const cA = mod.credentialsKey(new Headers({ cookie: 'a=1' }));
	const cB = mod.credentialsKey(new Headers({ cookie: 'a=2' }));
	const cC = mod.credentialsKey(new Headers({ authorization: 'Bearer tok' }));
	assert.equal(cA, mod.credentialsKey(new Headers({ cookie: 'a=1' })));
	assert.notEqual(cA, cB);
	assert.notEqual(cA, cC);
});
