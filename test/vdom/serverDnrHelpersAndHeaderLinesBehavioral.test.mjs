import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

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
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const dnr = await loadDnr();

function reqInfo(overrides) {
	return {
		url: 'https://example.test/',
		method: 'GET',
		destination: '',
		navigation: false,
		topLevel: false,
		source: 'https://example.test/',
		...overrides,
	};
}

describe('src/server/dnr.ts classifiers and header-line helpers', () => {
	test('resourceTypeOf prioritizes navigation and ping over destination and maps all groups', () => {
		assert.equal(
			dnr.resourceTypeOf(
				reqInfo({ navigation: true, topLevel: true, destination: 'image' }),
			),
			'main_frame',
		);
		assert.equal(
			dnr.resourceTypeOf(
				reqInfo({ navigation: true, topLevel: false, destination: 'document' }),
			),
			'sub_frame',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ ping: true, destination: 'image' })),
			'ping',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'fencedframe' })),
			'sub_frame',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'sharedstorageworklet' })),
			'script',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'xslt' })),
			'stylesheet',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'embed' })),
			'object',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'report' })),
			'csp_report',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'webbundle' })),
			'webbundle',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'websocket' })),
			'websocket',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'webtransport' })),
			'webtransport',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'empty' })),
			'xmlhttprequest',
		);
		assert.equal(
			dnr.resourceTypeOf(reqInfo({ destination: 'unknown-dest' })),
			'other',
		);
	});

	test('hostPermissionMatches handles <all_urls>, ws/wss folding, port stripping, and subdomain boundaries', () => {
		assert.equal(
			dnr.hostPermissionMatches('<all_urls>', new URL('wss://a.test/s')),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches('<all_urls>', new URL('file:///tmp/a')),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches('<all_urls>', new URL('data:text/plain,hi')),
			false,
		);
		assert.equal(
			dnr.hostPermissionMatches(
				'https://*.example.test:8443/*',
				new URL('wss://sub.example.test/live'),
			),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches(
				'https://*.example.test/*',
				new URL('https://example.test/'),
			),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches(
				'https://*.example.test/*',
				new URL('https://evil-example.test/'),
			),
			false,
		);
		assert.equal(
			dnr.hostPermissionMatches('*://*/path', new URL('ws://any.test/')),
			true,
		);
		assert.equal(
			dnr.hostPermissionMatches('*://*/path', new URL('ftp://any.test/')),
			false,
		);

		assert.equal(
			dnr.webStoreRequest(new URL('https://chromewebstore.google.com/detail')),
			true,
		);
		assert.equal(
			dnr.webStoreRequest(new URL('https://chrome.google.com/webstore/x')),
			true,
		);
		assert.equal(
			dnr.webStoreRequest(new URL('https://chrome.google.com/other')),
			false,
		);
	});

	test('headerLinesOf and splitHeaderLines filter and round-trip Set-Cookie case-insensitively', () => {
		const headers = new Headers();
		headers.append('x-multi', 'a');
		headers.append('x-multi', 'b');
		headers.append('set-cookie', 'ignored-from-headers=1');
		headers.set('content-type', 'text/html');

		const lines = dnr.headerLinesOf(headers, [
			['Set-Cookie', 'a=1; Path=/'],
			['SET-COOKIE', 'b=2; HttpOnly'],
			['x-other', 'ignored'],
		]);
		assert.deepEqual(lines, [
			['content-type', 'text/html'],
			['x-multi', 'a, b'],
			['set-cookie', 'a=1; Path=/'],
			['set-cookie', 'b=2; HttpOnly'],
		]);

		const split = dnr.splitHeaderLines([
			['X-Tag', 'one'],
			['X-Tag', 'two'],
			['Set-Cookie', 'c=3'],
		]);
		assert.equal(split.headers.get('x-tag'), 'one, two');
		assert.deepEqual(split.cookies, [['Set-Cookie', 'c=3']]);
	});
});
