import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleSyncAnswer() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/syncAnswer.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-route-url',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-route',
						namespace: 'stub-route',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-route' }, () => ({
						contents: `
							export function rewriterLibJS() {
								return 'https://proxy.test/stomp/rewriterLib.js';
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

async function bundleSyncAskConstants() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/syncAsk.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

async function withFakeXHR(handler, fn) {
	const prev = globalThis.XMLHttpRequest;
	const calls = [];
	class FakeXHR {
		constructor() {
			this._headers = {};
			this._method = '';
			this._url = '';
			this._async = true;
			this._resHeaders = {};
			this._responseText = '';
		}
		open(method, url, asyncFlag) {
			this._method = method;
			this._url = url;
			this._async = asyncFlag;
		}
		setRequestHeader(name, value) {
			this._headers[name] = value;
		}
		send() {
			const call = {
				method: this._method,
				url: this._url,
				asyncFlag: this._async,
				headers: { ...this._headers },
			};
			calls.push(call);
			const res = handler(call);
			this._resHeaders = res.headers ?? {};
			this._responseText = res.body ?? '';
		}
		getResponseHeader(name) {
			return this._resHeaders[name] ?? null;
		}
		get responseText() {
			return this._responseText;
		}
	}
	globalThis.XMLHttpRequest = FakeXHR;
	try {
		return await fn(calls);
	} finally {
		globalThis.XMLHttpRequest = prev;
	}
}

function makeClient({ syncAnswers, fetchCalls = [] } = {}) {
	return {
		syncAnswers,
		directory: '/stomp/k1/',
		url: new URL('https://proxy.test/stomp/k1/html/https%3A%2F%2Fa.test%2F'),
		config: {},
		nativeFetch(url, init) {
			fetchCalls.push({ url, init });
			return Promise.resolve();
		},
	};
}

test('syncAnswer skips XHR entirely when syncAnswers is false', async () => {
	const { syncAnswer } = await bundleSyncAnswer();
	await withFakeXHR(
		() => {
			throw new Error('should not be called');
		},
		(calls) => {
			const res = syncAnswer(
				makeClient({ syncAnswers: false }),
				'r1',
				Date.now() + 1000,
			);
			assert.equal(res, '');
			assert.equal(calls.length, 0);
		},
	);
});

test('syncAnswer probes HEAD when syncAnswers is undefined and notifies worker on miss', async () => {
	const { syncAnswer } = await bundleSyncAnswer();
	const { SYNC_PROBE_HEADER } = await bundleSyncAskConstants();
	const fetchCalls = [];

	await withFakeXHR(
		() => ({ headers: {} }),
		(calls) => {
			const client = makeClient({ syncAnswers: undefined, fetchCalls });
			assert.equal(syncAnswer(client, 'r2', Date.now() + 1000), '');
			assert.equal(syncAnswer(client, 'r3', Date.now() + 1000), '');
			assert.equal(calls.length, 1);
			assert.equal(calls[0].method, 'HEAD');
			assert.equal(calls[0].asyncFlag, false);
			assert.equal(calls[0].url, 'https://proxy.test/stomp/rewriterLib.js');
			assert.equal(calls[0].headers[SYNC_PROBE_HEADER], '1');
			assert.deepEqual(fetchCalls, [
				{ url: '/stomp/k1/xhr?n', init: { method: 'POST' } },
			]);
		},
	);
});

test('syncAnswer probes HEAD, succeeds, and returns prefixed cookie answer', async () => {
	const { syncAnswer } = await bundleSyncAnswer();
	const { SYNC_ANSWER_HEADER } = await bundleSyncAskConstants();
	const fetchCalls = [];

	await withFakeXHR(
		(call) => {
			if (call.method === 'HEAD') {
				return { headers: { [SYNC_ANSWER_HEADER]: '1' } };
			}
			return {
				headers: { [SYNC_ANSWER_HEADER]: '1' },
				body: 'stomp_ans=ok',
			};
		},
		(calls) => {
			const client = makeClient({ syncAnswers: undefined, fetchCalls });
			const out = syncAnswer(client, 'id42', Date.now() - 5);
			assert.equal(out, '; stomp_ans=ok');
			assert.equal(fetchCalls.length, 0);
			assert.equal(calls.length, 2);
			assert.equal(calls[0].method, 'HEAD');
			assert.equal(calls[1].method, 'GET');
			assert.equal(calls[1].url, '/stomp/k1/xhr?a=id42&w=0');
		},
	);
});

test('syncAnswer returns null on Firefox throw and stops asking after missing answer header', async () => {
	const { syncAnswer } = await bundleSyncAnswer();

	await withFakeXHR(
		() => {
			throw new Error('CSP refused');
		},
		() => {
			const ffClient = makeClient({ syncAnswers: true });
			assert.equal(syncAnswer(ffClient, 'r4', Date.now() + 500), null);
		},
	);

	const { syncAnswer: syncAnswer2 } = await bundleSyncAnswer();
	await withFakeXHR(
		() => ({ headers: {} }),
		(calls) => {
			const ffClient = makeClient({ syncAnswers: true });
			assert.equal(syncAnswer2(ffClient, 'r5', Date.now() + 500), '');
			assert.equal(syncAnswer2(ffClient, 'r6', Date.now() + 500), '');
			assert.equal(calls.length, 1);
		},
	);
});
