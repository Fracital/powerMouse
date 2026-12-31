import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStorageModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as StorageModule } from './src/inject/dom/modules/Storage.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'storage-stubs',
				setup(build) {
					const stubs = [
						[/profile$/, 'profile'],
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/LegacyFileSystem$/, 'LegacyFileSystem'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/stampHolders$/, 'stampHolders'],
						[/\.\/Sync$/, 'Sync'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							profile: `export function nativeStoreKey(k) { return k; }`,
							messages: `
								export const LEGACY_FS_CLEAR = 'legacyFsClear';
								export const LEGACY_FS_CLEARED = 'legacyFsCleared';
								export const STORAGE_EVENT = 'storageEvent';
								export const STORAGE_LANDED = 'storageLanded';
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							LegacyFileSystem: `export default class LegacyFileSystemModule {}`,
							Proxy: `
								export default class ProxyModule {}
								export function catchRequiredArguments(len, req, iface, name) {
									if (len < req) throw new TypeError(\`Failed to execute '\${name}' on '\${iface}'\`);
								}
								export function contextThis(that, fallback) {
									return that === undefined || that === null ? fallback : that;
								}
								export function usePrototype(obj, proto, fn) {
									const prev = Object.getPrototypeOf(obj);
									Object.setPrototypeOf(obj, proto);
									try { return fn(obj); } finally { Object.setPrototypeOf(obj, prev); }
								}
							`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `export class LazyMap extends Map {}`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `export function deferred() { throw new Error('unused'); }`,
							stampHolders: `
								export function hold() { return true; }
								export function onLeave() {}
								export function othersHold() { return true; }
							`,
							Sync: `
								export default class SyncModule {}
								export const WRITE_BUDGET = 40960;
								export function beaconInURL() { return true; }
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
	return mod.StorageModule;
}

const proxyModule = {
	wrapFunction(native, wrap, construct) {
		if (!construct) {
			return function (...args) {
				return wrap(native, this, args);
			};
		}
		function Wrapped(...args) {
			return wrap(native, this, args, new.target);
		}
		Wrapped.prototype = native.prototype;
		return Wrapped;
	},
	standInClass: (mock) => mock,
	bindNatives(proto, map) {
		for (const key of Reflect.ownKeys(proto)) {
			const desc = Reflect.getOwnPropertyDescriptor(proto, key);
			if (desc && typeof desc.value === 'function' && key !== 'constructor') {
				const fn = desc.value;
				Reflect.defineProperty(proto, key, {
					...desc,
					value(...args) {
						return Reflect.apply(fn, map.get(this) ?? this, args);
					},
				});
			} else if (desc && desc.get) {
				const get = desc.get;
				Reflect.defineProperty(proto, key, {
					...desc,
					get() {
						return Reflect.apply(get, map.get(this) ?? this, []);
					},
				});
			}
		}
	},
	mirrorClass() {},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('StorageModule proxies localStorage, caches reads, enforces quota, wraps StorageEvent, and dispatches STORAGE_EVENT', async () => {
	const StorageModule = await loadStorageModule();
	const stampBacking = new Map();
	class FakeStorage {
		getItem(k) {
			return stampBacking.get(k) ?? null;
		}
		setItem(k, v) {
			stampBacking.set(k, String(v));
		}
		removeItem(k) {
			stampBacking.delete(k);
		}
	}
	const stampStorage = new FakeStorage();
	const listeners = [];
	const dispatched = [];
	class FakeEvent {
		constructor(type, init = {}) {
			this.type = type;
			this.isTrusted = !!init.isTrusted;
			this.stopped = false;
		}
		stopImmediatePropagation() {
			this.stopped = true;
		}
	}
	class FakeStorageEvent extends FakeEvent {
		constructor(type, init = {}) {
			super(type, init);
			this.key = init.key ?? null;
			this.oldValue = init.oldValue ?? null;
			this.newValue = init.newValue ?? null;
			this._storageArea = init.storageArea ?? null;
		}
		get storageArea() {
			return this._storageArea;
		}
	}

	const g = {
		DOMException: FakeDOMException,
		Storage: FakeStorage,
		Document: class FakeDocument {},
		Event: FakeEvent,
		StorageEvent: FakeStorageEvent,
		closed: false,
		addEventListener(type, fn, capture) {
			listeners.push({ type, fn, capture: !!capture });
		},
		dispatchEvent(ev) {
			dispatched.push(ev);
		},
	};
	Object.defineProperties(g, {
		localStorage: {
			configurable: true,
			get() {
				return stampStorage;
			},
		},
		sessionStorage: {
			configurable: true,
			get() {
				return stampStorage;
			},
		},
	});

	const serverStore = new Map([['init', 'hello']]);
	const syncCalls = [];
	const syncMod = {
		jsonAPI(url) {
			syncCalls.push(url);
			if (url.endsWith('getSmall')) {
				return [[...serverStore.keys()], [...serverStore.entries()]];
			}
			if (url.endsWith('getUsage')) {
				let total = 0;
				for (const [k, v] of serverStore) total += k.length + v.length;
				return [total, [0]];
			}
			if (url.endsWith('getKeys')) {
				return [...serverStore.keys()];
			}
			return null;
		},
		tryJsonAPI(_budget, url, _origin, ...rest) {
			syncCalls.push(url);
			if (url.endsWith('setItem')) {
				serverStore.set(rest[0], rest[1]);
				return { value: null };
			}
			if (url.endsWith('removeItem')) {
				serverStore.delete(rest[0]);
				return { value: null };
			}
			if (url.endsWith('clear')) {
				serverStore.clear();
				return { value: null };
			}
			return null;
		},
	};
	let swListener = null;
	const client = {
		global: g,
		directory: '/stomp/',
		storageKey: 'https://a.example',
		profile: '',
		syncFrozen: false,
		syncSeed: null,
		url: { toString: () => 'https://a.example/page' },
		originOf: () => 'https://proxy.example',
		codec: { encode: (s) => encodeURIComponent(s) },
		onServiceWorkerMessage(fn) {
			swListener = fn;
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'SyncModule') return syncMod;
			return null;
		},
	};

	new StorageModule(client).apply();

	// Illegal constructor
	assert.throws(() => new g.Storage(), {
		name: 'TypeError',
		message: 'Illegal constructor',
	});

	// Read populates cache via getSmall; second read uses cache
	const ls = g.localStorage;
	assert.equal(ls.getItem('init'), 'hello');
	assert.equal(ls.getItem('init'), 'hello');
	assert.equal(syncCalls.filter((u) => u.endsWith('getSmall')).length, 1);

	// Property proxy operations + length/key/removeItem/clear
	ls.foo = 'bar';
	assert.equal(ls.foo, 'bar');
	assert.equal('foo' in ls, true);
	assert.equal(ls.length, 2);
	assert.deepEqual(Object.keys(ls).sort(), ['foo', 'init']);
	delete ls.foo;
	assert.equal(ls.getItem('foo'), null);

	// Quota exceeded throws QuotaExceededError
	assert.throws(() => ls.setItem('big', 'x'.repeat(5 * 1024 * 1024)), {
		name: 'QuotaExceededError',
	});

	// StorageEvent accepts proxied localStorage as storageArea
	const sev = new g.StorageEvent('storage', { key: 'k', storageArea: ls });
	assert.equal(sev.storageArea, ls);

	// Trusted browser storage event is stopped
	const cap = listeners.find((l) => l.type === 'storage' && l.capture);
	assert.ok(cap);
	const trustedEv = new FakeEvent('storage', { isTrusted: true });
	cap.fn(trustedEv);
	assert.equal(trustedEv.stopped, true);

	// Worker STORAGE_EVENT dispatches synthetic storage event with proxied storageArea
	swListener({
		storageEvent: {
			sender: 'other-tab',
			origin: 'https://a.example',
			store: 'localStorage',
			key: 'syncKey',
			oldValue: null,
			newValue: 'syncVal',
		},
	});
	assert.equal(dispatched.length, 1);
	assert.equal(dispatched[0].key, 'syncKey');
	assert.equal(dispatched[0].storageArea, ls);

	// Closed window returns null
	g.closed = true;
	assert.equal(g.localStorage, null);
	assert.equal(g.sessionStorage, null);
});
