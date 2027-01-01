import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadWorkerXhrModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-worker-xhr-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const proxyStub = join(dir, 'proxy.mjs');
		const fetchStub = join(dir, 'fetch.mjs');
		const unrouteStub = join(dir, 'unroute.mjs');
		const routeStub = join(dir, 'routeURL.mjs');
		const uploadStub = join(dir, 'upload.mjs');
		const errorsStub = join(dir, 'errors.mjs');
		const timerStub = join(dir, 'timer.mjs');

		writeFileSync(
			proxyStub,
			`
export default class ProxyModule {}
export function classConstant(cls, name, value) {
	Object.defineProperty(cls, name, { value, enumerable: true });
	Object.defineProperty(cls.prototype, name, { value, enumerable: true });
}
export function onEventTarget() {}
`,
		);
		writeFileSync(
			fetchStub,
			`
export function adoptTypeMark() {}
export function isStompHeader() { return false; }
export function pageHeaderRecord() { return {}; }
`,
		);
		writeFileSync(
			unrouteStub,
			`export function unrouteURL(_client, url) { return url; }\n`,
		);
		writeFileSync(
			routeStub,
			`
export function routeRefused(u) { return 'refused:' + u.url.href; }
export function routeXHR(u) { return 'xhr:' + u.url.href; }
`,
		);
		writeFileSync(
			uploadStub,
			`
export function trackUploadListeners() {
	return { track() {}, has() { return false; } };
}
`,
		);
		writeFileSync(errorsStub, `export function withStack(e) { return e; }\n`);
		writeFileSync(
			timerStub,
			`
export function armTimeout() {}
export function timedOut() { return false; }
`,
		);

		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`
export { default as XMLHttpRequestModule } from ${JSON.stringify(join(rootDir, 'src/inject/worker/modules/XMLHttpRequest.ts'))};
export { default as StompURL } from ${JSON.stringify(join(rootDir, 'src/StompURL.ts'))};
`,
		);

		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
							path: proxyStub,
						}));
						build.onResolve({ filter: /modules\/Fetch$/ }, () => ({
							path: fetchStub,
						}));
						build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
							path: unrouteStub,
						}));
						build.onResolve({ filter: /\.\.\/\.\.\/\.\.\/routeURL$/ }, () => ({
							path: routeStub,
						}));
						build.onResolve({ filter: /uploadListeners$/ }, () => ({
							path: uploadStub,
						}));
						build.onResolve({ filter: /nativeErrors$/ }, () => ({
							path: errorsStub,
						}));
						build.onResolve({ filter: /xhrTimer$/ }, () => ({
							path: timerStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeNativeXhrClass() {
	return class NativeXMLHttpRequest {
		open() {}
		send() {}
		setRequestHeader() {}
		getAllResponseHeaders() {
			return '';
		}
		get responseType() {
			return '';
		}
		set responseType(_v) {}
		get withCredentials() {
			return false;
		}
		set withCredentials(_v) {}
		get timeout() {
			return 0;
		}
		set timeout(_v) {}
		get status() {
			return 0;
		}
		get statusText() {
			return '';
		}
		get response() {
			return null;
		}
		get responseURL() {
			return '';
		}
	};
}

function makeHarness(StompURL, fetchImpl) {
	const proxyModule = {
		wrapFunction(target, wrapper) {
			return function (...args) {
				return wrapper(target, this, args);
			};
		},
		standInClass(cls) {
			return cls;
		},
		mirrorClass() {},
	};
	const global = {
		JSON,
		Blob,
		DOMException,
		fetch: fetchImpl,
		XMLHttpRequest: makeNativeXhrClass(),
		XMLHttpRequestEventTarget: EventTarget,
	};
	const codec = {
		encode: (s) => s,
		decode: (s) => s,
		encodeStable: (s) => s,
	};
	const client = {
		global,
		url: new StompURL('https://app.example/worker.js', codec, '/stomp/'),
		baseHref: 'https://app.example/worker.js',
		config: {},
		getModule: () => proxyModule,
		requestVerdict: () => false,
		mixedContent: () => false,
		nativeFetch: fetchImpl,
	};
	return { client, global };
}

test('worker XMLHttpRequest sanitizes timeout, ignores document/invalid responseType, and guards responseText', async () => {
	const prevXhr = globalThis.XMLHttpRequest;
	const prevProgress = globalThis.ProgressEvent;
	globalThis.XMLHttpRequest = makeNativeXhrClass();
	globalThis.ProgressEvent = class ProgressEvent extends Event {
		constructor(type, init) {
			super(type);
			Object.assign(this, init);
		}
	};
	try {
		const { XMLHttpRequestModule, StompURL } = await loadWorkerXhrModule();
		const { client, global } = makeHarness(StompURL, async () => {
			throw new Error('unexpected fetch');
		});
		new XMLHttpRequestModule(client).apply();

		const xhr = new global.XMLHttpRequest();
		assert.equal(xhr.readyState, 0);
		assert.equal(xhr.status, 0);
		assert.equal(xhr.responseType, '');
		assert.equal(xhr.timeout, 0);
		assert.equal(xhr.withCredentials, false);

		xhr.timeout = 250;
		assert.equal(xhr.timeout, 250);
		xhr.timeout = -10;
		assert.equal(xhr.timeout, 0);
		xhr.timeout = Number.NaN;
		assert.equal(xhr.timeout, 0);
		xhr.timeout = Number.POSITIVE_INFINITY;
		assert.equal(xhr.timeout, 0);

		const warnings = [];
		const prevWarn = console.warn;
		console.warn = (...args) => warnings.push(args.join(' '));
		try {
			xhr.responseType = 'document';
			assert.equal(xhr.responseType, '');
			xhr.responseType = 'bogus';
			assert.equal(xhr.responseType, '');
			assert.equal(warnings.length, 1);
		} finally {
			console.warn = prevWarn;
		}

		xhr.responseType = 'json';
		assert.equal(xhr.responseType, 'json');
		assert.throws(
			() => xhr.responseText,
			(err) => err.name === 'InvalidStateError',
		);
	} finally {
		globalThis.XMLHttpRequest = prevXhr;
		globalThis.ProgressEvent = prevProgress;
	}
});

test('worker XMLHttpRequest async send transitions states and returns fresh objects for json responseType', async () => {
	const prevXhr = globalThis.XMLHttpRequest;
	const prevProgress = globalThis.ProgressEvent;
	const prevFetch = globalThis.fetch;
	globalThis.XMLHttpRequest = makeNativeXhrClass();
	globalThis.ProgressEvent = class ProgressEvent extends Event {
		constructor(type, init) {
			super(type);
			Object.assign(this, init);
		}
	};
	const requests = [];
	const fetchImpl = async (url, init) => {
		requests.push({ url, init });
		return new Response(JSON.stringify({ ok: true, n: 42 }), {
			status: 200,
			statusText: 'OK',
			headers: { 'content-type': 'application/json' },
		});
	};
	globalThis.fetch = fetchImpl;
	try {
		const { XMLHttpRequestModule, StompURL } = await loadWorkerXhrModule();
		const { client, global } = makeHarness(StompURL, fetchImpl);
		new XMLHttpRequestModule(client).apply();

		const xhr = new global.XMLHttpRequest();
		const states = [];
		xhr.addEventListener('readystatechange', () => states.push(xhr.readyState));

		await new Promise((resolve, reject) => {
			xhr.addEventListener('load', resolve);
			xhr.addEventListener('error', () => reject(new Error('xhr error')));
			xhr.responseType = 'json';
			xhr.open('GET', '/data.json', true);
			xhr.setRequestHeader('X-Test', '1');
			xhr.send();
		});

		assert.equal(requests.length, 1);
		assert.deepEqual(states, [1, 2, 3, 4]);
		assert.equal(xhr.status, 200);
		assert.equal(xhr.statusText, 'OK');
		const first = xhr.response;
		const second = xhr.response;
		assert.deepEqual(first, { ok: true, n: 42 });
		assert.deepEqual(second, { ok: true, n: 42 });
		assert.notEqual(first, second);
	} finally {
		globalThis.fetch = prevFetch;
		globalThis.XMLHttpRequest = prevXhr;
		globalThis.ProgressEvent = prevProgress;
	}
});

test('worker XMLHttpRequest rejects invalid request header names with SyntaxError', async () => {
	const prevXhr = globalThis.XMLHttpRequest;
	const prevProgress = globalThis.ProgressEvent;
	globalThis.XMLHttpRequest = makeNativeXhrClass();
	globalThis.ProgressEvent = class ProgressEvent extends Event {
		constructor(type, init) {
			super(type);
			Object.assign(this, init);
		}
	};
	try {
		const { XMLHttpRequestModule, StompURL } = await loadWorkerXhrModule();
		const { client, global } = makeHarness(StompURL, async () => {
			throw new Error('unexpected fetch');
		});
		new XMLHttpRequestModule(client).apply();

		const xhr = new global.XMLHttpRequest();
		xhr.open('GET', '/check', true);
		assert.throws(
			() => xhr.setRequestHeader('bad header', 'v'),
			(err) => err.name === 'SyntaxError',
		);
	} finally {
		globalThis.XMLHttpRequest = prevXhr;
		globalThis.ProgressEvent = prevProgress;
	}
});
