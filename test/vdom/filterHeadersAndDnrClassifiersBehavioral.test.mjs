import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					locationURL,
					filterNativeRequestHeaders,
					filterResponseHeaders,
					browserBytes,
				} from './src/server/filterHeaders.ts';
				export {
					resourceTypeOf,
					webStoreRequest,
					hostPermissionMatches,
				} from './src/server/dnr.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { parseConfig } from './src/config.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('filterHeaders locationURL, native request clone, response filtering, and singleContentType', async () => {
	const {
		locationURL,
		filterNativeRequestHeaders,
		filterResponseHeaders,
		StompURL,
		parseConfig,
	} = await loadModules();

	const base = new URL('https://example.test/dir/page.html');
	assert.equal(locationURL('/next', base)?.href, 'https://example.test/next');
	// Raw UTF-8 byte string for snowman (E2 98 83) is percent-escaped per byte.
	assert.equal(
		locationURL('/\u00e2\u0098\u0083', base)?.href,
		'https://example.test/%E2%98%83',
	);
	assert.equal(locationURL('http://[invalid', base), null);

	const config = parseConfig({ directory: '/stomp/', codec: 'generic' }, 'k');
	const page = new StompURL(base.href, config.codec, '/stomp/');

	let hookCalled = false;
	const reqOut = filterNativeRequestHeaders(
		new Headers({ accept: 'text/html', 'x-test': '1' }),
		page,
		(_raw, out) => {
			hookCalled = true;
			out.set('x-added', 'yes');
		},
	);
	assert.equal(hookCalled, true);
	assert.equal(reqOut.get('x-test'), '1');
	assert.equal(reqOut.get('x-added'), 'yes');

	const upstream = new Headers({
		'content-security-policy': "default-src 'none'",
		'strict-transport-security': 'max-age=31536000',
		'set-cookie': 'a=1',
		'cross-origin-embedder-policy': 'require-corp',
		'content-type': 'text/html; charset=utf-8, text/html',
		location: '/redirected',
		'x-keep': 'ok',
	});

	// Redirect status rewrites Location and strips binding headers.
	const redir = filterResponseHeaders(upstream, 302, page, (res) => {
		return `/stomp/rewritten?u=${encodeURIComponent(res.url.href)}`;
	});
	assert.equal(redir.get('content-security-policy'), null);
	assert.equal(redir.get('strict-transport-security'), null);
	assert.equal(redir.get('set-cookie'), null);
	assert.equal(redir.get('cross-origin-embedder-policy'), null);
	assert.equal(redir.get('x-keep'), 'ok');
	assert.equal(redir.get('content-type'), 'text/html;charset=utf-8');
	assert.equal(
		redir.get('location'),
		'/stomp/rewritten?u=https%3A%2F%2Fexample.test%2Fredirected',
	);

	// Non-redirect status leaves Location untouched.
	const created = filterResponseHeaders(upstream, 201, page, () => '/bad');
	assert.equal(created.get('location'), '/redirected');
});

test('browserBytes converts non-ASCII Content-Disposition filename and sets URL fallback on navigation', async () => {
	const { browserBytes } = await loadModules();
	const dlUrl = new URL('https://example.test/files/report.pdf');

	const headers = new Headers({
		'content-disposition': 'attachment; filename="\u00e2\u0098\u0083.txt"',
	});
	browserBytes(headers, dlUrl, false);
	assert.match(
		headers.get('content-disposition') ?? '',
		/filename\*=UTF-8''%E2%98%83\.txt/,
	);
	assert.ok(headers.get('server-timing'));

	const navHeaders = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(navHeaders, dlUrl, true);
	assert.match(
		navHeaders.get('content-disposition') ?? '',
		/filename\*=UTF-8''report\.pdf/,
	);
});

test('dnr resourceTypeOf, webStoreRequest, and hostPermissionMatches cover Chrome classification rules', async () => {
	const { resourceTypeOf, webStoreRequest, hostPermissionMatches } =
		await loadModules();

	assert.equal(
		resourceTypeOf({ navigation: true, topLevel: true, destination: '' }),
		'main_frame',
	);
	assert.equal(
		resourceTypeOf({ navigation: true, topLevel: false, destination: '' }),
		'sub_frame',
	);
	assert.equal(
		resourceTypeOf({ navigation: false, ping: true, destination: '' }),
		'ping',
	);
	assert.equal(resourceTypeOf({ destination: 'document' }), 'main_frame');
	assert.equal(resourceTypeOf({ destination: 'iframe' }), 'sub_frame');
	assert.equal(resourceTypeOf({ destination: 'script' }), 'script');
	assert.equal(resourceTypeOf({ destination: 'audioworklet' }), 'script');
	assert.equal(resourceTypeOf({ destination: 'style' }), 'stylesheet');
	assert.equal(resourceTypeOf({ destination: 'image' }), 'image');
	assert.equal(resourceTypeOf({ destination: 'font' }), 'font');
	assert.equal(resourceTypeOf({ destination: 'video' }), 'media');
	assert.equal(resourceTypeOf({ destination: 'object' }), 'object');
	assert.equal(resourceTypeOf({ destination: 'report' }), 'csp_report');
	assert.equal(resourceTypeOf({ destination: 'webbundle' }), 'webbundle');
	assert.equal(resourceTypeOf({ destination: 'websocket' }), 'websocket');
	assert.equal(resourceTypeOf({ destination: 'webtransport' }), 'webtransport');
	assert.equal(resourceTypeOf({ destination: '' }), 'xmlhttprequest');
	assert.equal(resourceTypeOf({ destination: 'empty' }), 'xmlhttprequest');
	assert.equal(resourceTypeOf({ destination: 'manifest' }), 'other');

	assert.equal(
		webStoreRequest(new URL('https://chromewebstore.google.com/detail/abc')),
		true,
	);
	assert.equal(
		webStoreRequest(new URL('https://chrome.google.com/webstore/category')),
		true,
	);
	assert.equal(
		webStoreRequest(new URL('https://chrome.google.com/other')),
		false,
	);
	assert.equal(
		webStoreRequest(new URL('https://chromewebstore.google.com.evil.test/')),
		false,
	);

	assert.equal(
		hostPermissionMatches('<all_urls>', new URL('https://a.test/')),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://sub.example.com/x'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://notexample.com/x'),
		),
		false,
	);
	assert.equal(
		hostPermissionMatches(
			'https://api.example.com:8443/*',
			new URL('wss://api.example.com/ws'),
		),
		true,
	);
});
