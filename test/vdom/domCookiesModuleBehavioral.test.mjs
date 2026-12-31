import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookiesModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { CookiesModule } from './src/inject/dom/modules/Cookies.ts';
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
				if (typeof globalThis.EventTarget === 'undefined') {
					globalThis.EventTarget = class EventTarget { addEventListener() {} };
				}
				if (typeof globalThis.window === 'undefined') {
					globalThis.window = globalThis;
				}
				if (!Reflect.getOwnPropertyDescriptor(globalThis.window, 'parent')?.get) {
					Object.defineProperty(globalThis.window, 'parent', {
						configurable: true,
						get() { return globalThis.window; },
					});
				}
			`,
		},
		plugins: [
			{
				name: 'cookies-stubs',
				setup(build) {
					const stubs = [
						[/encodeCookie$/, 'encodeCookie'],
						[/partition$/, 'partition'],
						[/profile$/, 'profile'],
						[/server\/Cookies$/, 'serverCookies'],
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/rewriter$/, 'rewriter'],
						[/Client$/, 'Client'],
						[/stampHolders$/, 'stampHolders'],
						[/\.\/Sync$/, 'Sync'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							encodeCookie: `export const JAR_TURN_COOKIE = '__stomp_turn';`,
							partition: `export function partitionSite(p) { return p || null; }`,
							profile: `export function nativeStoreKey(k) { return k; }`,
							serverCookies: `
								export class BrowserCookieArray extends Array {
									toString() { return this.map((c) => c.name + '=' + c.value).join('; '); }
								}
								export function compareCookies(a, b) { return a.created - b.created; }
								export function cookieMatches() { return true; }
								export function parseCookie(raw, _url, _ps, { now }) {
									const [nv] = String(raw).split(';');
									const eq = nv.indexOf('=');
									if (eq === -1) return null;
									const name = nv.slice(0, eq).trim();
									const value = nv.slice(eq + 1).trim();
									return { id: name + '::/', name, value, created: now, httpOnly: false };
								}
							`,
							messages: `export const COOKIES_CHANGED = 'cookiesChanged';`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `
								export default class ProxyModule {}
								export function invokeGlobal() {}
							`,
							Unroute: `export function routedPrefix(c) { return 'https://proxy.example' + c.directory; }`,
							ownCollections: `
								export class LazyMap extends Map {}
								export class LazySet extends Set {}
							`,
							rewriter: `
								export function getDomain(h) { return h; }
								export function getPublicSuffix() { return 'example'; }
							`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							stampHolders: `
								export function hold() { return true; }
								export function onLeave() {}
								export function othersHold() { return true; }
							`,
							Sync: `
								export default class SyncModule {}
								export const BEACON_QUOTA = 65536;
								export const WRITE_BUDGET = 40960;
							`,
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
	return mod.CookiesModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('CookiesModule caches reads, filters httpOnly, applies receipts, falls back to ordered fetch, and honors cookieAverse', async () => {
	const CookiesModule = await loadCookiesModule();
	const backing = new Map();
	class FakeStorage {
		getItem(k) {
			return backing.get(k) ?? null;
		}
		setItem(k, v) {
			backing.set(k, String(v));
		}
		removeItem(k) {
			backing.delete(k);
		}
	}
	const ls = new FakeStorage();
	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'cookie', {
		configurable: true,
		enumerable: true,
		get() {
			return '';
		},
		set() {},
	});
	Object.defineProperty(FakeDocument.prototype, 'defaultView', {
		configurable: true,
		get() {
			return g;
		},
	});
	const doc = new FakeDocument();
	const g = {
		Document: FakeDocument,
		document: doc,
		Storage: FakeStorage,
	};
	Object.defineProperty(g, 'localStorage', {
		configurable: true,
		get() {
			return ls;
		},
	});

	const syncCalls = [];
	const fetchCalls = [];
	let swListener = null;
	let failSyncWrite = false;
	const syncMod = {
		tryJsonAPI(_budget, url, ...args) {
			syncCalls.push({ url, args });
			if (url.endsWith('cookies/get')) {
				return {
					value: [
						{ id: 'a::/', name: 'a', value: '1', created: 1, httpOnly: false },
						{ id: 's::/', name: 's', value: 'sec', created: 2, httpOnly: true },
					],
				};
			}
			if (url.endsWith('cookies/set')) {
				if (failSyncWrite) return null;
				return {
					value: {
						outcomes: [
							[
								'b::/',
								{
									id: 'b::/',
									name: 'b',
									value: '2',
									created: 3,
									httpOnly: false,
								},
							],
						],
						receipt: 'rcpt-1',
					},
				};
			}
			return null;
		},
	};
	const client = {
		global: g,
		url: {
			url: new URL('https://a.example/page'),
			toString: () => 'https://a.example/page',
		},
		directory: '/stomp/',
		partition: '',
		profile: '',
		storageKey: 'https://a.example',
		syncSeed: null,
		syncFrozen: false,
		cookieAverse: false,
		cookieReads: 0,
		responseListeners: new Set(),
		onServiceWorkerMessage(fn) {
			swListener = fn;
		},
		async routedFetch(url, init) {
			fetchCalls.push({ url, init });
			return { ok: true, status: 200, statusText: 'OK' };
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'SyncModule') return syncMod;
			return null;
		},
	};

	const mod = new CookiesModule(client);
	mod.apply();
	mod.recordWrites();
	let changes = 0;
	mod.changeListeners.add(() => changes++);

	// First read fetches from sync bridge and filters httpOnly; second read uses cache
	assert.equal(doc.cookie, 'a=1');
	assert.equal(doc.cookie, 'a=1');
	assert.equal(syncCalls.length, 1);
	assert.equal(client.cookieReads, 1);

	// Sync write applies outcome in place and keeps view fresh for matching receipt
	doc.cookie = 'b=2';
	assert.equal(doc.cookie, 'a=1; b=2');
	assert.equal(changes, 1);
	assert.equal(syncCalls.length, 2);
	swListener({ cookiesChanged: { domain: 'a.example', receipt: 'rcpt-1' } });
	assert.equal(doc.cookie, 'a=1; b=2');
	assert.equal(syncCalls.length, 2);

	// Non-matching receipt invalidates view so next read asks worker
	swListener({ cookiesChanged: { domain: 'a.example', receipt: 'other' } });
	assert.equal(doc.cookie, 'a=1');
	assert.equal(syncCalls.length, 3);

	// Async fallback when tryJsonAPI returns null applies optimistically and sends ordered fetch
	failSyncWrite = true;
	doc.cookie = 'c=3';
	assert.equal(doc.cookie, 'a=1; c=3');
	assert.equal(fetchCalls.length, 1);
	assert.match(fetchCalls[0].url, /cookies\/ordered\?sender=/);
	assert.equal(mod.takeWrites().length, 2);

	// cookieAverse hides reads and ignores writes
	client.cookieAverse = true;
	assert.equal(doc.cookie, '');
	doc.cookie = 'ignored=1';
	assert.equal(fetchCalls.length, 1);
});
