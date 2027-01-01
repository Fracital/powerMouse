import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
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
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

function makeStorageIdb() {
	const stores = new Map();
	const ensure = (name) => {
		let m = stores.get(name);
		if (!m) {
			m = new Map();
			stores.set(name, m);
		}
		return m;
	};
	return {
		stores,
		createObjectStore: (n) => {
			ensure(n);
			return { createIndex() {} };
		},
		async clear(name) {
			ensure(name).clear();
		},
		async get(name, key) {
			return ensure(name).get(key);
		},
		async put(name, value) {
			ensure(name).set(value.key, value);
		},
		async delete(name, key) {
			ensure(name).delete(key);
		},
		async getAll(name) {
			return [...ensure(name).values()];
		},
		async getFromIndex(name, indexName, key) {
			if (indexName !== 'key') return undefined;
			return ensure(name).get(key);
		},
		async getAllFromIndex(name, indexName, origin) {
			if (indexName !== 'origin') return [];
			const o = origin && typeof origin === 'object' ? origin.only : origin;
			return [...ensure(name).values()].filter((v) => v.origin === o);
		},
		async getAllKeysFromIndex(name, indexName, origin) {
			if (indexName !== 'origin') return [];
			const o = origin && typeof origin === 'object' ? origin.only : origin;
			return [...ensure(name).values()]
				.filter((v) => v.origin === o)
				.map((v) => v.key);
		},
		transaction(name) {
			const m = ensure(name);
			return {
				done: Promise.resolve(),
				store: {
					get: async (k) => m.get(k),
					put: async (v) => m.set(v.key, v),
					delete: async (k) => m.delete(k),
					getAll: async () => [...m.values()],
					index: (indexName) => ({
						getAll: async (origin) =>
							indexName === 'origin'
								? [...m.values()].filter((v) => v.origin === origin)
								: [],
						getAllKeys: async (origin) =>
							indexName === 'origin'
								? [...m.values()]
										.filter((v) => v.origin === origin)
										.map((v) => v.key)
								: [],
					}),
				},
			};
		},
	};
}

test('server/Storage covers openStorage, CRUD, forgetSiteStorage, and clearStorageKey', async () => {
	const idb = makeStorageIdb();
	idb.stores.set(
		'sessionStorage',
		new Map([
			[
				'stale',
				{ key: 'stale', origin: 'https://a.test', item: 'k', value: 'v' },
			],
		]),
	);
	const deletedDbs = [];
	const deletedCaches = [];
	const removedDirs = [];
	const prevIdb = globalThis.indexedDB;
	const prevKeyRange = globalThis.IDBKeyRange;
	const prevCaches = globalThis.caches;
	const prevNav = globalThis.navigator;
	const prevClients = globalThis.clients;
	const posted = [];

	globalThis.IDBKeyRange = {
		only: (v) => ({ only: v }),
		bound: (l, u) => ({ lower: l, upper: u }),
	};

	globalThis.indexedDB = {
		databases: async () => [
			{ name: 'db1@https://a.test' },
			{ name: 'db2@https://a.test^https://top.test' },
			{ name: 'db3@https://other.test' },
		],
		deleteDatabase: (name) => {
			deletedDbs.push(name);
			const req = { onsuccess: null, onerror: null, onblocked: null };
			queueMicrotask(() => req.onsuccess?.());
			return req;
		},
	};
	globalThis.caches = {
		keys: async () => [
			'c1@https://a.test',
			'c2@https://a.test^https://top.test',
			'c3@https://other.test',
		],
		delete: async (name) => {
			deletedCaches.push(name);
			return true;
		},
	};
	Object.defineProperty(globalThis, 'navigator', {
		configurable: true,
		value: {
			...prevNav,
			storage: {
				getDirectory: async () => ({
					removeEntry: async (name, opts) => removedDirs.push({ name, opts }),
				}),
			},
		},
	});
	globalThis.clients = {
		matchAll: async () => [
			{ url: 'https://proxy.example/a', postMessage: (m) => posted.push(m) },
		],
		get: async () => undefined,
	};
	globalThis.__storageTest = { idb };

	try {
		const mod = await loadModule('src/server/Storage.ts', {
			'../storeDB': `export async function openStoreDB(_name, _ver, opts) {
				if (opts && opts.upgrade) opts.upgrade(globalThis.__storageTest.idb);
				return globalThis.__storageTest.idb;
			}`,
			'./Router': `
				export default class Router {}
				export const json = (s, b) => new Response(JSON.stringify(b), { status: s });
				export const jsonAPI = () => {};
			`,
			'./windowURLs': `export const windowURL = () => new URL('https://a.test/');`,
		});

		const hosts = await mod.openStorage();
		// sessionStorage is cleared when opened.
		assert.equal(idb.stores.get('sessionStorage').size, 0);

		// Basic CRUD.
		await hosts.localStorage.setItem('https://a.test', 'foo', 'bar');
		await hosts.localStorage.setItem('https://a.test', 'num', '42');
		assert.equal(
			await hosts.localStorage.getItem('https://a.test', 'foo'),
			'bar',
		);
		assert.equal(
			await hosts.localStorage.getItem('https://a.test', 'missing'),
			undefined,
		);
		assert.deepEqual(
			(await hosts.localStorage.getKeys('https://a.test')).sort(),
			['foo', 'num'],
		);
		await hosts.localStorage.removeItem('https://a.test', 'num');
		assert.deepEqual(await hosts.localStorage.getKeys('https://a.test'), [
			'foo',
		]);

		// getItemPart returns slice, length, and tag.
		const part = await hosts.localStorage.getItemPart(
			'https://a.test',
			'foo',
			1,
		);
		assert.equal(part?.part, 'ar');
		assert.equal(part?.length, 3);
		assert.equal(typeof part?.tag, 'string');

		// forgetSiteStorage clears first-party + partitioned stores and spares other sites.
		await hosts.sessionStorage.setItem('https://a.test', 's', '1');
		await mod.forgetSiteStorage('https://a.test', hosts);
		assert.deepEqual(await hosts.localStorage.getKeys('https://a.test'), []);
		assert.deepEqual(await hosts.sessionStorage.getKeys('https://a.test'), []);
		assert.deepEqual(deletedDbs.sort(), [
			'db1@https://a.test',
			'db2@https://a.test^https://top.test',
		]);
		assert.deepEqual(deletedCaches.sort(), [
			'c1@https://a.test',
			'c2@https://a.test^https://top.test',
		]);

		// clearStorageKey targets only the exact storage key and calls OPFS removeEntry.
		deletedDbs.length = 0;
		deletedCaches.length = 0;
		await hosts.localStorage.setItem('https://a.test', 'keep', '1');
		await mod.clearStorageKey('https://a.test', hosts);
		assert.deepEqual(await hosts.localStorage.getKeys('https://a.test'), []);
		assert.deepEqual(deletedDbs, ['db1@https://a.test']);
		assert.deepEqual(deletedCaches, ['c1@https://a.test']);
		assert.deepEqual(removedDirs, [
			{ name: encodeURIComponent('https://a.test'), opts: { recursive: true } },
		]);
	} finally {
		globalThis.indexedDB = prevIdb;
		globalThis.IDBKeyRange = prevKeyRange;
		globalThis.caches = prevCaches;
		Object.defineProperty(globalThis, 'navigator', {
			configurable: true,
			value: prevNav,
		});
		globalThis.clients = prevClients;
		delete globalThis.__storageTest;
	}
});

test('server/serviceWorker isHttpOrHttpsUrl validates schemes and host labels', async () => {
	const prevSelf = globalThis.self;
	globalThis.self = {
		registration: { scope: 'https://proxy.example/stomp/' },
		location: {
			origin: 'https://proxy.example',
			href: 'https://proxy.example/stomp/sw.js',
		},
		clients: {
			matchAll: async () => [],
			claim: async () => {},
		},
		skipWaiting: () => {},
		addEventListener: () => {},
	};
	try {
		const { isHttpOrHttpsUrl } = await loadModule(
			'src/server/serviceWorker.ts',
			{
				'./createServer': `
				export default async function createServer() { return {}; }
				export const addressCodec = async () => undefined;
				export const addressHub = async () => undefined;
				export const openDatabasesEarly = () => {};
				export const publicSuffix = () => '';
				export const servedSealedCodec = async () => false;
				export const slotHome = () => undefined;
			`,
			},
		);

		assert.equal(isHttpOrHttpsUrl('https://example.com'), true);
		assert.equal(isHttpOrHttpsUrl('http://localhost:8080/path?a=1#frag'), true);
		assert.equal(isHttpOrHttpsUrl('https://sub-1.example.co.uk/'), true);
		assert.equal(isHttpOrHttpsUrl('ftp://example.com/file'), false);
		assert.equal(isHttpOrHttpsUrl('javascript:alert(1)'), false);
		assert.equal(isHttpOrHttpsUrl('about:blank'), false);
		assert.equal(isHttpOrHttpsUrl(''), false);
		assert.equal(isHttpOrHttpsUrl('https://[::1'), false);
		assert.equal(isHttpOrHttpsUrl('http://'), false);
	} finally {
		globalThis.self = prevSelf;
	}
});
