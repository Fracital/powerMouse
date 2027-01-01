import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDnr() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					resourceTypeOf,
					hostPermissionMatches,
					webStoreRequest,
					headerLinesOf,
					splitHeaderLines,
				} from './src/server/dnr.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('resourceTypeOf maps navigation, ping, and all fetch destinations', async () => {
	const { resourceTypeOf } = await loadDnr();
	const rt = (overrides) =>
		resourceTypeOf({
			navigation: false,
			topLevel: false,
			ping: false,
			destination: '',
			...overrides,
		});

	assert.equal(rt({ navigation: true, topLevel: true }), 'main_frame');
	assert.equal(rt({ navigation: true, topLevel: false }), 'sub_frame');
	assert.equal(rt({ ping: true, destination: 'image' }), 'ping');
	assert.equal(rt({ destination: 'document' }), 'main_frame');
	assert.equal(rt({ destination: 'fencedframe' }), 'sub_frame');
	assert.equal(rt({ destination: 'sharedstorageworklet' }), 'script');
	assert.equal(rt({ destination: 'xslt' }), 'stylesheet');
	assert.equal(rt({ destination: 'track' }), 'media');
	assert.equal(rt({ destination: 'embed' }), 'object');
	assert.equal(rt({ destination: 'report' }), 'csp_report');
	assert.equal(rt({ destination: 'webbundle' }), 'webbundle');
	assert.equal(rt({ destination: 'websocket' }), 'websocket');
	assert.equal(rt({ destination: 'webtransport' }), 'webtransport');
	assert.equal(rt({ destination: '' }), 'xmlhttprequest');
	assert.equal(rt({ destination: 'empty' }), 'xmlhttprequest');
	assert.equal(rt({ destination: 'manifest' }), 'other');
});

test('hostPermissionMatches handles all_urls, socket schemes, ports, and wildcard boundaries', async () => {
	const { hostPermissionMatches, webStoreRequest } = await loadDnr();

	for (const ok of [
		'http://a.test/',
		'https://a.test/',
		'ws://a.test/',
		'wss://a.test/',
		'ftp://a.test/',
		'file:///tmp/x',
	]) {
		assert.equal(hostPermissionMatches('<all_urls>', new URL(ok)), true, ok);
	}
	assert.equal(
		hostPermissionMatches('<all_urls>', new URL('data:text/plain,x')),
		false,
	);
	assert.equal(
		hostPermissionMatches('not-a-pattern', new URL('https://a.test/')),
		false,
	);

	assert.equal(
		hostPermissionMatches('*://*/*', new URL('wss://a.test/s')),
		true,
	);
	assert.equal(
		hostPermissionMatches('*://*/*', new URL('ftp://a.test/')),
		false,
	);
	assert.equal(
		hostPermissionMatches('http://example.com/*', new URL('ws://example.com/')),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://example.com/*',
			new URL('wss://example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'http://example.com:8080/*',
			new URL('http://example.com/'),
		),
		true,
	);

	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://a.b.example.com/'),
		),
		true,
	);
	assert.equal(
		hostPermissionMatches(
			'https://*.example.com/*',
			new URL('https://notexample.com/'),
		),
		false,
	);

	assert.equal(
		webStoreRequest(new URL('https://chromewebstore.google.com/detail/x')),
		true,
	);
	assert.equal(
		webStoreRequest(new URL('https://chrome.google.com/webstore/detail/x')),
		true,
	);
	assert.equal(
		webStoreRequest(new URL('https://chrome.google.com/other')),
		false,
	);
});

test('headerLinesOf and splitHeaderLines isolate and roundtrip Set-Cookie lines', async () => {
	const { headerLinesOf, splitHeaderLines } = await loadDnr();

	const h = new Headers({
		'content-type': 'application/json',
		'set-cookie': 'from-headers=1',
	});
	const lines = headerLinesOf(h, [
		['Set-Cookie', 'a=1; HttpOnly'],
		['set-cookie', 'b=2'],
		['x-ignored-raw', 'nope'],
	]);
	assert.deepEqual(lines, [
		['content-type', 'application/json'],
		['set-cookie', 'a=1; HttpOnly'],
		['set-cookie', 'b=2'],
	]);

	const split = splitHeaderLines(lines);
	assert.equal(split.headers.get('content-type'), 'application/json');
	assert.equal(split.headers.has('set-cookie'), false);
	assert.deepEqual(split.cookies, [
		['set-cookie', 'a=1; HttpOnly'],
		['set-cookie', 'b=2'],
	]);
});
