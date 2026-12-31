import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleStorageAccess() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/storageAccess.ts';
				export { default as ProxyModule } from './src/inject/modules/Proxy';
				export { storageRedirects } from './src/inject/storageRedirect';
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
				name: 'stub-storage-access-deps',
				setup(build) {
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /storageRedirect$/ }, () => ({
						path: 'stub-redirect',
						namespace: 'stub-redirect',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-redirect' }, () => ({
						contents: `export const storageRedirects = new WeakMap();`,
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

function makeFixture({
	nativeSharedWorkerErr = { name: 'SyntaxError' },
	bcClosed = [],
	revoked = [],
} = {}) {
	const globalObj = { tag: 'window' };
	const navObj = { tag: 'navigator' };
	const idbNative = { tag: 'idb-native' };
	const cachesNative = { tag: 'caches-native' };
	const locksNative = { tag: 'locks-native' };
	const storageMgr = { tag: 'storage-mgr' };
	const seenCtor = [];

	class FakeHandle {
		get localStorage() {
			return { native: 'ls' };
		}
		get sessionStorage() {
			return { native: 'ss' };
		}
		get indexedDB() {
			return { handle: 'idb' };
		}
		get caches() {
			return { handle: 'caches' };
		}
		get locks() {
			return { handle: 'locks' };
		}
		estimate() {
			return Promise.resolve({ native: true });
		}
		getDirectory() {
			return Promise.resolve({ native: true });
		}
		createObjectURL() {
			return 'blob:proxy-temp';
		}
		revokeObjectURL(url) {
			revoked.push(url);
		}
		BroadcastChannel(name) {
			const ch = {
				name,
				close() {
					bcClosed.push(name);
				},
			};
			return ch;
		}
		SharedWorker() {
			throw nativeSharedWorkerErr;
		}
		passthrough(x) {
			return x * 2;
		}
	}

	const client = {
		url: { url: new URL('https://site.test/page') },
		global: globalObj,
		firstParty: false,
		firstPartyNativeKey: 'fp-key-1',
		getModule() {
			return {
				wrapFunction(target, handler) {
					return function (...args) {
						return handler(target, this, args);
					};
				},
			};
		},
	};

	const managerCalls = [];
	const taken = {
		area(store, key) {
			return { store, key };
		},
		stores: {
			indexedDB() {
				assert.equal(this, globalObj);
				return idbNative;
			},
			caches() {
				assert.equal(this, globalObj);
				return cachesNative;
			},
			locks() {
				assert.equal(this, navObj);
				return locksNative;
			},
		},
		navigator: navObj,
		storage: storageMgr,
		estimate() {
			managerCalls.push({ op: 'estimate', mgr: this });
			return Promise.resolve({ quota: 100 });
		},
		getDirectory() {
			managerCalls.push({ op: 'getDirectory', mgr: this });
			return Promise.resolve({ dir: true });
		},
		createObjectURL(blob) {
			return `blob:first-party:${blob}`;
		},
		revokeObjectURL(url) {
			revoked.push(`taken:${url}`);
		},
		BroadcastChannel: class {
			constructor(name) {
				seenCtor.push({ kind: 'BC', name, firstParty: client.firstParty });
				this.name = name;
			}
		},
		SharedWorker: class {
			constructor(url) {
				seenCtor.push({ kind: 'SW', url, firstParty: client.firstParty });
				this.url = url;
			}
		},
	};

	return {
		handle: new FakeHandle(),
		FakeHandle,
		client,
		taken,
		idbNative,
		cachesNative,
		locksNative,
		storageMgr,
		managerCalls,
		seenCtor,
	};
}

test('storageAccessHandle hooks storage areas, redirects stores, and is idempotent', async () => {
	const { storageAccessHandle, storageRedirects } = await bundleStorageAccess();
	const fx = makeFixture();
	const ret1 = storageAccessHandle(fx.client, fx.taken, fx.handle);
	assert.equal(ret1, fx.handle);

	const hookedLS = Object.getOwnPropertyDescriptor(
		fx.FakeHandle.prototype,
		'localStorage',
	).get;
	storageAccessHandle(fx.client, fx.taken, fx.handle);
	assert.equal(
		Object.getOwnPropertyDescriptor(fx.FakeHandle.prototype, 'localStorage')
			.get,
		hookedLS,
	);

	assert.deepEqual(fx.handle.localStorage, {
		store: 'localStorage',
		key: 'https://site.test',
	});
	assert.deepEqual(fx.handle.sessionStorage, {
		store: 'sessionStorage',
		key: 'https://site.test',
	});

	assert.deepEqual(storageRedirects.get(fx.handle.indexedDB), [
		fx.idbNative,
		'fp-key-1',
	]);
	assert.deepEqual(storageRedirects.get(fx.handle.caches), [
		fx.cachesNative,
		'fp-key-1',
	]);
	assert.deepEqual(storageRedirects.get(fx.handle.locks), [
		fx.locksNative,
		'fp-key-1',
	]);
	assert.equal(fx.handle.passthrough(21), 42);
});

test('storageAccessHandle reuses manager for estimate/getDirectory and proxies URL methods', async () => {
	const { storageAccessHandle, storageRedirects } = await bundleStorageAccess();
	const revoked = [];
	const fx = makeFixture({ revoked });
	storageAccessHandle(fx.client, fx.taken, fx.handle);

	assert.deepEqual(await fx.handle.estimate(), { quota: 100 });
	assert.deepEqual(await fx.handle.getDirectory(), { dir: true });
	assert.equal(fx.managerCalls[0].mgr, fx.managerCalls[1].mgr);
	assert.deepEqual(storageRedirects.get(fx.managerCalls[0].mgr), [
		fx.storageMgr,
		'fp-key-1',
	]);

	assert.equal(fx.handle.createObjectURL('b1'), 'blob:first-party:b1');
	fx.handle.revokeObjectURL('blob:x');
	assert.deepEqual(revoked, ['blob:proxy-temp', 'blob:x', 'taken:blob:x']);
});

test('storageAccessHandle constructs BroadcastChannel and SharedWorker under firstParty flag', async () => {
	const { storageAccessHandle } = await bundleStorageAccess();
	const bcClosed = [];
	const fx = makeFixture({ bcClosed });
	storageAccessHandle(fx.client, fx.taken, fx.handle);

	const bc = fx.handle.BroadcastChannel('chat');
	assert.equal(bc.name, 'chat');
	assert.equal(bcClosed.length, 1);
	assert.equal(fx.client.firstParty, false);

	const sw = fx.handle.SharedWorker('/worker.js');
	assert.equal(sw.url, '/worker.js');
	assert.equal(fx.client.firstParty, false);
	assert.deepEqual(fx.seenCtor, [
		{ kind: 'BC', name: 'chat', firstParty: true },
		{ kind: 'SW', url: '/worker.js', firstParty: true },
	]);

	// Non-SyntaxError from native SharedWorker check is rethrown
	const secErr = Object.assign(new Error('denied'), { name: 'SecurityError' });
	const fx2 = makeFixture({ nativeSharedWorkerErr: secErr });
	storageAccessHandle(fx2.client, fx2.taken, fx2.handle);
	assert.throws(() => fx2.handle.SharedWorker('/w.js'), /denied/);
});
