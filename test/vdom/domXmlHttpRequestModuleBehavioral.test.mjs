import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadXHRModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as XMLHttpRequestModule } from './src/inject/dom/modules/XMLHttpRequest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				if (typeof globalThis.ProgressEvent === 'undefined') {
					globalThis.ProgressEvent = class ProgressEvent extends Event {
						constructor(type, init = {}) {
							super(type);
							this.lengthComputable = !!init.lengthComputable;
							this.loaded = init.loaded ?? 0;
							this.total = init.total ?? 0;
						}
					};
				}
			`,
		},
		plugins: [
			{
				name: 'xhr-stubs',
				setup(build) {
					const stubs = [
						[/routeURL$/, 'routeURL'],
						[/StompURL$/, 'StompURL'],
						[/transport\/messages$/, 'messages'],
						[/Module$/, 'Module'],
						[/modules\/Fetch$/, 'Fetch'],
						[/MixedContent$/, 'MixedContent'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/uploadListeners$/, 'uploadListeners'],
						[/xhrText$/, 'xhrText'],
						[/xhrTimer$/, 'xhrTimer'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/responseDocuments$/, 'responseDocuments'],
						[/BlobDocuments$/, 'BlobDocuments'],
						[/\.\/Sync$/, 'Sync'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `export function routeXHR(u) { return 'https://proxy.example/stomp/xhr/' + encodeURIComponent(u.href || u); }`,
							StompURL: `export default class StompURL { constructor(u) { this.href = u.href || String(u); } }`,
							messages: `
								export const ABORT_HEADER = 'x-s-abort';
								export const CREDENTIALS_HEADER = 'x-s-cred';
								export const OPAQUE_HEADER = 'x-s-opaque';
								export const PREFLIGHT_HEADER = 'x-s-preflight';
								export const TIMEOUT_HEADER = 'x-s-timeout';
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Fetch: `
								export function adoptTypeMark() {}
								export function isStompHeader(h) { return String(h).toLowerCase().startsWith('x-s-'); }
								export function jarChanges() { return []; }
								export function pageHeaderRecord(headers) {
									const out = {};
									for (const [k, v] of headers) out[k] = v;
									return out;
								}
								export function reportOnly() {}
							`,
							MixedContent: `export default class MixedContentModule {}`,
							Proxy: `
								export default class ProxyModule {}
								export function classConstant(ctor, name, val) { ctor[name] = val; }
								export function onEventTarget() {}
							`,
							Unroute: `
								export default class UnrouteModule {}
								export function unrouteURL(_c, u) {
									const s = String(u);
									const p = 'https://proxy.example/stomp/xhr/';
									return s.startsWith(p) ? decodeURIComponent(s.slice(p.length)) : null;
								}
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `export class LazyWeakSet extends WeakSet {}`,
							uploadListeners: `
								export function trackUploadListeners() {
									return { track() {}, listening: () => false };
								}
							`,
							xhrText: `
								export function decodeText(buf) { return new TextDecoder('utf-8').decode(buf); }
								export function finalMime(_ov, ct) { return { essence: (ct || 'text/plain').split(';')[0], charset: 'utf-8' }; }
								export function isXMLType() { return false; }
								export function overrideMime(m) { return m; }
							`,
							xhrTimer: `
								export function armTimeout() {}
								export function timedOut() { return false; }
							`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								export function deferred(name) {
									if (name === 'xhrMessage') return (k, d) => k + (d ? ':' + d : '');
									if (name === 'checkedHeader') return (_g, args) => [String(args[0]), String(args[1])];
									if (name === 'checkedMethod') return (_g, m) => String(m).toUpperCase();
									if (name === 'notOpened') return () => new Error('not opened');
									return () => {};
								}
							`,
							responseDocuments: `export const responseURLs = new WeakMap();`,
							BlobDocuments: `export default class BlobDocumentsModule {}`,
							Sync: `export default class SyncModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.XMLHttpRequestModule;
}

const proxyModule = {
	standInClass: (mock) => mock,
	mirrorClass() {},
};

test('XMLHttpRequestModule handles async GET, json re-parse, header guards, abort, and sync-xhr blocking', async () => {
	const XMLHttpRequestModule = await loadXHRModule();
	class FakeNativeXHR {
		open() {}
		send() {}
		get responseType() {
			return '';
		}
		set responseType(_v) {}
		get response() {
			return null;
		}
		get responseXML() {
			return null;
		}
	}
	class FakeDOMParser {
		parseFromString() {
			return null;
		}
	}
	class FakeDocument {
		querySelector() {
			return null;
		}
	}
	const g = {
		Blob,
		JSON,
		EventTarget,
		XMLHttpRequest: FakeNativeXHR,
		XMLHttpRequestEventTarget: EventTarget,
		DOMParser: FakeDOMParser,
		Document: FakeDocument,
		DOMException,
		btoa,
		setTimeout,
	};

	const aborted = [];
	const capturedHeaders = [];
	let fetchResolver = null;
	const client = {
		global: g,
		syncXHRBlocked: false,
		opaqueRequests: false,
		baseHref: 'https://a.example/page',
		url: { href: 'https://a.example/page' },
		encodingParse: (u, b) => new URL(u, b),
		connectRefusal: () => false,
		notifyResponse() {},
		abortRequest: (id) => aborted.push(id),
		controlledClient: () => null,
		async routedFetch(url, init) {
			capturedHeaders.push({ url, headers: init.headers });
			if (fetchResolver) {
				return new Promise((resolve) => {
					fetchResolver = resolve;
				});
			}
			const body = JSON.stringify({ ok: true });
			const res = new Response(body, {
				status: 200,
				statusText: 'OK',
				headers: { 'content-type': 'application/json', 'x-custom': 'yes' },
			});
			Object.defineProperty(res, 'url', {
				value:
					'https://proxy.example/stomp/xhr/' +
					encodeURIComponent('https://a.example/api/data'),
			});
			return res;
		},
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new XMLHttpRequestModule(client).apply();

	// Illegal constructor on XMLHttpRequestEventTarget
	assert.throws(() => new g.XMLHttpRequestEventTarget(), {
		name: 'TypeError',
		message: 'Illegal constructor',
	});

	// Async JSON request
	const xhr = new g.XMLHttpRequest();
	const states = [];
	xhr.addEventListener('readystatechange', () => states.push(xhr.readyState));
	xhr.open('GET', '/api/data', true);
	xhr.responseType = 'json';
	xhr.setRequestHeader('X-S-Evil', 'drop-me');
	xhr.setRequestHeader('X-Real', 'keep');
	const done = new Promise((resolve) =>
		xhr.addEventListener('loadend', resolve),
	);
	xhr.send();
	await done;

	assert.equal(xhr.status, 200);
	assert.equal(xhr.readyState, g.XMLHttpRequest.DONE);
	assert.deepEqual(states, [1, 2, 3, 4]);
	assert.equal(xhr.responseURL, 'https://a.example/api/data');
	assert.equal(xhr.getResponseHeader('x-custom'), 'yes');
	assert.equal(xhr.getResponseHeader('bad header!'), null);
	assert.match(xhr.getAllResponseHeaders(), /x-custom: yes\r\n/);
	assert.equal('x-s-evil' in capturedHeaders[0].headers, false);
	assert.equal(capturedHeaders[0].headers['x-real'], 'keep');

	// responseType='json' parses a fresh object on every read
	const r1 = xhr.response;
	const r2 = xhr.response;
	assert.deepEqual(r1, { ok: true });
	assert.notEqual(r1, r2);
	assert.throws(() => xhr.responseText, { name: 'InvalidStateError' });

	// abort() calls client.abortRequest and transitions to DONE/0
	fetchResolver = true;
	const xhr2 = new g.XMLHttpRequest();
	const events = [];
	xhr2.addEventListener('abort', () => events.push('abort'));
	xhr2.addEventListener('loadend', () => events.push('loadend'));
	xhr2.open('GET', '/api/slow', true);
	xhr2.send();
	xhr2.abort();
	assert.equal(aborted.length, 1);
	assert.equal(xhr2.readyState, g.XMLHttpRequest.DONE);
	assert.equal(xhr2.status, 0);
	assert.deepEqual(events, ['abort', 'loadend']);

	// sync-xhr blocked throws NetworkError
	client.syncXHRBlocked = true;
	const xhr3 = new g.XMLHttpRequest();
	xhr3.open('GET', '/api/sync', false);
	assert.throws(() => xhr3.send(), { name: 'NetworkError' });
});
