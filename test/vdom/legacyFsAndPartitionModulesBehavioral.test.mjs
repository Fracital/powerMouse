import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as LegacyFileSystemModule } from './src/inject/modules/LegacyFileSystem.ts';
				export { default as PartitionModule } from './src/inject/modules/Partition.ts';
				export { legacyFileSystemParts } from './src/inject/legacyFileSystemParts';
				export { cacheCallParts } from './src/inject/cacheCallParts';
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
				name: 'legacyfs-partition-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/legacyFileSystemParts$/, 'legacyFileSystemParts'],
						[/cacheCallParts$/, 'cacheCallParts'],
						[/storageRedirect$/, 'storageRedirect'],
						[/\.\/Fetch$/, 'Fetch'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							legacyFileSystemParts: `export const legacyFileSystemParts = { partition: null, drop: null };`,
							cacheCallParts: `export const cacheCallParts = { calls: null };`,
							storageRedirect: `
								export function redirected(that, key) { return [that, key]; }
								export function unsuffixed(name, key) {
									const s = '@' + key;
									return name.endsWith(s) ? name.slice(0, -s.length) : name;
								}
							`,
							Fetch: `
								export function adoptTypeMark(r) { r._marked = true; }
								export function cacheableResponse(r) { return r; }
							`,
							Proxy: `export default class ProxyModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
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
};

test('LegacyFileSystemModule lazily initializes partition hooks and delegates drop()', async () => {
	const { LegacyFileSystemModule, legacyFileSystemParts } = await loadModules();
	let initCalls = 0;
	const dropped = [];
	const origReq = () => 'native-req';
	legacyFileSystemParts.partition = () => () => {
		initCalls++;
		return {
			webkitRequestFileSystem: (_t, _that, args) => 'part:' + args[0],
			webkitResolveLocalFileSystemURL: (_t, _that, args) => 'res:' + args[0],
		};
	};
	legacyFileSystemParts.drop = () => (_g, req, key, profile, done) => {
		dropped.push({ req, key, profile });
		done();
	};
	const g = {
		webkitRequestFileSystem: origReq,
		webkitResolveLocalFileSystemURL: () => 'native-res',
	};
	const mod = new LegacyFileSystemModule({
		global: g,
		profile: 'p1',
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	});
	mod.apply();
	assert.equal(initCalls, 0);
	assert.equal(g.webkitRequestFileSystem('tmp'), 'part:tmp');
	assert.equal(g.webkitResolveLocalFileSystemURL('u'), 'res:u');
	assert.equal(initCalls, 1);

	let doneCalled = false;
	mod.drop('site-a', () => (doneCalled = true));
	assert.equal(doneCalled, true);
	assert.deepEqual(dropped, [{ req: origReq, key: 'site-a', profile: 'p1' }]);
});

test('PartitionModule scopes BroadcastChannel, LockManager, CacheStorage, Cache, and StorageManager.getDirectory', async () => {
	const { PartitionModule, cacheCallParts } = await loadModules();
	cacheCallParts.calls = () => () => ({
		addAll: async () => 'added',
		match: async () => 'matched-cache',
	});

	class FakeBroadcastChannel {
		constructor(name) {
			this._name = name;
		}
		get name() {
			return this._name;
		}
	}
	class FakeLock {
		constructor(name) {
			this._name = name;
		}
		get name() {
			return this._name;
		}
	}
	const lockCalls = [];
	class FakeLockManager {
		request(name) {
			lockCalls.push(name);
			return new FakeLock(name);
		}
		async query() {
			return {
				held: [{ name: 'a@k1' }, { name: 'b@k2' }],
				pending: [{ name: 'c@k1' }],
			};
		}
	}
	const openedCaches = [];
	class FakeCacheStorage {
		open(name) {
			openedCaches.push(name);
			return name;
		}
		has(name) {
			return openedCaches.includes(name);
		}
		delete(name) {
			return name;
		}
		async keys() {
			return ['assets@k1', 'other@k2'];
		}
		async match() {
			return 'native-match';
		}
	}
	class FakeCache {
		async match() {
			return { ok: true };
		}
		async matchAll() {
			return [{ ok: true }];
		}
		async delete(req) {
			return req;
		}
		async keys(req) {
			return [req];
		}
		async put(req, res) {
			return [req, res];
		}
		async add() {
			return 'native-add';
		}
		async addAll() {
			return 'native-addAll';
		}
	}
	class FakeStorageManager {
		async getDirectory() {
			return {
				getDirectoryHandle: (name, opts) => ({ dir: name, opts }),
			};
		}
	}

	const g = {
		Object,
		Request,
		BroadcastChannel: FakeBroadcastChannel,
		Lock: FakeLock,
		LockManager: FakeLockManager,
		CacheStorage: FakeCacheStorage,
		Cache: FakeCache,
		StorageManager: FakeStorageManager,
	};
	new PartitionModule({
		global: g,
		nativeKey: 'k1',
		firstPartyNativeKey: 'fp',
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	}).apply();

	// BroadcastChannel scoping + new guard
	assert.throws(() => g.BroadcastChannel('chan'), TypeError);
	const bc = new g.BroadcastChannel('chan');
	assert.equal(bc._name, 'chan@k1');
	assert.equal(bc.name, 'chan');

	// LockManager scoping and filtering
	const lm = new FakeLockManager();
	const lock = lm.request('sync');
	assert.equal(lock._name, 'sync@k1');
	assert.equal(lock.name, 'sync');
	assert.deepEqual(await lm.query(), {
		held: [{ name: 'a' }],
		pending: [{ name: 'c' }],
	});

	// CacheStorage scoping and match delegation
	const cs = new FakeCacheStorage();
	assert.equal(cs.open('assets'), 'assets@k1');
	assert.equal(cs.has('assets'), true);
	assert.deepEqual(await cs.keys(), ['assets']);
	assert.equal(await cs.match('https://a.example/x'), 'matched-cache');

	// Cache match adopts type mark and add delegates
	const cache = new FakeCache();
	const hit = await cache.match('https://a.example/x');
	assert.equal(hit._marked, true);
	assert.equal(await cache.add('https://a.example/x'), 'added');

	// StorageManager.getDirectory opens per-key handle
	const dir = await new FakeStorageManager().getDirectory();
	assert.deepEqual(dir, { dir: 'k1', opts: { create: true } });
});
