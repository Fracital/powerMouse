import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSyncRelay() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { syncRelay } from './src/inject/dom/syncRelay.ts';
				export { SYNC_RELAY_ROUTE } from './src/transport/messages';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-syncrelay-deps',
				setup(build) {
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `
							export const routedPrefix = (c) => c._prefix;
							export const unrouteURL = (_c, href) => {
								const p = 'https://proxy.test/stomp/k1/xhr/';
								return href.startsWith(p) ? decodeURIComponent(href.slice(p.length)) : null;
							};
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /rewriter$/ }, () => ({
						path: 'stub-rw',
						namespace: 'stub-rw',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rw' }, () => ({
						contents: `
							export const getPublicSuffix = (h) => h.split('.').slice(-1)[0];
							export const getDomain = (h) => h.split('.').slice(-2).join('.');
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Cookies$/ }, () => ({
						path: 'stub-cookies',
						namespace: 'stub-cookies',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-cookies' }, () => ({
						contents: `export class CookiesModule {}`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function withFakeXHR(handler, fn) {
	const prev = globalThis.XMLHttpRequest;
	const calls = [];
	class FakeXHR {
		open(method, url, asyncFlag) {
			this._method = method;
			this._url = url;
			this._async = asyncFlag;
		}
		send(body) {
			const parsed = JSON.parse(body);
			calls.push({
				method: this._method,
				url: this._url,
				asyncFlag: this._async,
				payload: parsed,
			});
			this._res = handler(parsed);
		}
		get responseText() {
			return typeof this._res === 'string'
				? this._res
				: JSON.stringify(this._res);
		}
	}
	globalThis.XMLHttpRequest = FakeXHR;
	try {
		return await fn(calls);
	} finally {
		globalThis.XMLHttpRequest = prev;
	}
}

function makeClient({
	codec = 'plain',
	cookieKnown = [],
	seedCookies = [],
} = {}) {
	const cookieSets = [];
	let invalidated = 0;
	const cookiesMod = {
		known: cookieKnown,
		invalidate() {
			invalidated++;
		},
	};
	const client = {
		config: { codec },
		scope: '/stomp/',
		_prefix: '/stomp/k1/',
		storageKey: 'sk-1',
		partition: 'https://app.test',
		url: { url: new URL('https://app.test/dir/page#frag') },
		userAgentIdentity: { userAgent: 'UA/1' },
		global: { navigator: { languages: ['en-US', 'en'] } },
		syncSeed: { key: 'sk-1', cookies: seedCookies },
		getModule: () => cookiesMod,
		routedFetch(url, init) {
			cookieSets.push({ url, body: JSON.parse(init.body) });
			return Promise.resolve();
		},
	};
	return {
		client,
		cookieSets,
		cookieKnown,
		getInvalidated: () => invalidated,
	};
}

test('syncRelay blocks sealed codecs and rejects unrouted URLs before touching XHR', async () => {
	const { syncRelay } = await bundleSyncRelay();
	await withFakeXHR(
		() => {
			throw new Error('should not call XHR');
		},
		(calls) => {
			const sealed = makeClient({ codec: 'siv' });
			assert.deepEqual(
				syncRelay(sealed.client, {
					url: 'https://proxy.test/stomp/k1/xhr/https%3A%2F%2Fapp.test%2Fa',
					init: {},
				}),
				{ error: { message: 'The synchronous request cannot be relayed' } },
			);

			const unrouted = makeClient();
			assert.deepEqual(
				syncRelay(unrouted.client, {
					url: 'https://other.test/nope',
					init: {},
				}),
				{ error: { message: 'Not found' } },
			);
			assert.equal(calls.length, 0);
		},
	);
});

test('syncRelay sends same-origin POST with cookies, strips x-stomp headers, and persists response cookies', async () => {
	const { syncRelay, SYNC_RELAY_ROUTE } = await bundleSyncRelay();
	const { client, cookieSets, cookieKnown, getInvalidated } = makeClient({
		seedCookies: [
			{
				id: 'sid@app.test/',
				name: 'sid',
				value: 'secret',
				domain: 'app.test',
				hostOnly: true,
				path: '/',
				secure: false,
				httpOnly: true,
				sameSite: 'lax',
				created: 1,
			},
		],
	});

	await withFakeXHR(
		() => ({
			status: 200,
			statusText: 'OK',
			url: 'https://app.test/api',
			headers: [['content-type', 'application/json']],
			body: Buffer.from('{"ok":true}').toString('base64'),
			cookies: [['https://app.test/api', 'theme=dark; Path=/']],
		}),
		async (calls) => {
			const res = syncRelay(client, {
				url:
					'https://proxy.test/stomp/k1/xhr/' +
					encodeURIComponent('https://app.test/api'),
				init: {
					method: 'post',
					headers: {
						'X-Stomp-Internal': '1',
						'X-Custom': ['a', 'b'],
					},
				},
				body: 'hello',
			});

			assert.equal(res.init.status, 200);
			assert.equal(res.base64, Buffer.from('{"ok":true}').toString('base64'));
			assert.equal(calls[0].url, `/stomp/${SYNC_RELAY_ROUTE}`);
			assert.equal(calls[0].asyncFlag, false);

			const headers = calls[0].payload.headers;
			assert.equal(
				headers.some(([k]) => k.toLowerCase().startsWith('x-stomp-')),
				false,
			);
			const getHeader = (name) =>
				headers.find(([k]) => k.toLowerCase() === name)?.[1];
			assert.equal(getHeader('cookie'), 'sid=secret');
			assert.equal(getHeader('origin'), 'https://app.test');
			assert.equal(getHeader('referer'), 'https://app.test/dir/page');
			assert.equal(getHeader('sec-fetch-site'), 'same-origin');
			assert.equal(getHeader('content-type'), 'text/plain;charset=UTF-8');
			assert.equal(
				calls[0].payload.body,
				Buffer.from('hello').toString('base64'),
			);

			assert.equal(cookieKnown.length, 1);
			assert.equal(cookieKnown[0].name, 'theme');
			assert.equal(cookieSets.length, 1);
			assert.equal(cookieSets[0].url, '/stomp/k1/cookies/set');
			await new Promise((r) => setTimeout(r, 10));
			assert.equal(getInvalidated(), 1);
		},
	);
});

test('syncRelay enforces cross-origin CORS headers and handles XHR throw', async () => {
	const { syncRelay } = await bundleSyncRelay();
	const { client } = makeClient();
	const crossUrl =
		'https://proxy.test/stomp/k1/xhr/' +
		encodeURIComponent('https://cdn.other/data');

	// Missing ACAO -> CORS error
	await withFakeXHR(
		() => ({
			status: 200,
			statusText: 'OK',
			url: 'https://cdn.other/data',
			headers: [],
			body: '',
		}),
		() => {
			assert.deepEqual(syncRelay(client, { url: crossUrl, init: {} }), {
				error: { message: 'The response was refused by CORS' },
			});
		},
	);

	// Wildcard ACAO with credentials: 'include' -> CORS error
	await withFakeXHR(
		() => ({
			status: 200,
			statusText: 'OK',
			url: 'https://cdn.other/data',
			headers: [['access-control-allow-origin', '*']],
			body: '',
		}),
		() => {
			assert.deepEqual(
				syncRelay(client, { url: crossUrl, init: { credentials: 'include' } }),
				{ error: { message: 'The response was refused by CORS' } },
			);
		},
	);

	// Matching ACAO + ACAC -> allowed
	await withFakeXHR(
		() => ({
			status: 200,
			statusText: 'OK',
			url: 'https://cdn.other/data',
			headers: [
				['access-control-allow-origin', 'https://app.test'],
				['access-control-allow-credentials', 'true'],
			],
			body: 'b2s=',
		}),
		() => {
			const res = syncRelay(client, {
				url: crossUrl,
				init: { credentials: 'include' },
			});
			assert.equal(res.base64, 'b2s=');
		},
	);

	// XHR throw -> relay failure
	await withFakeXHR(
		() => {
			throw new Error('network error');
		},
		() => {
			assert.deepEqual(syncRelay(client, { url: crossUrl, init: {} }), {
				error: { message: 'The synchronous request could not be relayed' },
			});
		},
	);
});
