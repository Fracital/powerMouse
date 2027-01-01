import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadPartitionModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as PartitionModule } from './src/inject/modules/Partition.ts';
				export { storageRedirects } from './src/inject/storageRedirect';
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
				name: 'part-mod-stubs',
				setup(build) {
					const stubs = [
						[/cacheCallParts$/, 'cacheCallParts'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/\.\/Fetch$/, 'Fetch'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							cacheCallParts: `export const cacheCallParts = {};`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Fetch: `
								export const adoptTypeMark = () => {};
								export const cacheableResponse = (r) => r;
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

test('PartitionModule scopes BroadcastChannel, LockManager, and Lock names with handle redirect', async () => {
	const { PartitionModule, storageRedirects } = await loadPartitionModule();

	class FakeBC {
		constructor(name) {
			if (arguments.length === 0)
				throw new TypeError('1 argument required, but only 0 present.');
			this._name = name;
		}
	}
	Object.defineProperty(FakeBC.prototype, 'name', {
		get() {
			return this._name;
		},
		configurable: true,
	});
	const lockCalls = [];
	class FakeLock {
		constructor(n) {
			this._name = n;
		}
	}
	Object.defineProperty(FakeLock.prototype, 'name', {
		get() {
			return this._name;
		},
		configurable: true,
	});
	class FakeLockManager {
		request(name, cb) {
			lockCalls.push({ self: this, name });
			return cb?.();
		}
		async query() {
			return {
				held: [
					{ name: 'a@site-k', mode: 'exclusive' },
					{ name: 'b@other-k', mode: 'shared' },
					{ name: 'c@fp-k', mode: 'exclusive' },
				],
				pending: [{ name: 'p@site-k', mode: 'shared' }],
			};
		}
	}
	const proxyModule = {
		wrapFunction: (target, handler, isCtor) => {
			function wrapped(...args) {
				return handler(target, this, args, isCtor ? new.target : undefined);
			}
			if (isCtor && target?.prototype) wrapped.prototype = target.prototype;
			return wrapped;
		},
	};
	const g = {
		BroadcastChannel: FakeBC,
		Lock: FakeLock,
		LockManager: FakeLockManager,
		Object,
	};
	// PartitionModule reads global.Object.prototype.isPrototypeOf unconditionally.
	new PartitionModule({
		nativeKey: 'site-k',
		firstPartyNativeKey: 'fp-k',
		global: g,
		getModule: () => proxyModule,
	}).apply();

	// BroadcastChannel: non-new throws; 0-arg preserves native TypeError; named scopes/unscopes.
	assert.throws(() => g.BroadcastChannel('ch'), /new/);
	assert.throws(() => new g.BroadcastChannel(), /1 argument required/);
	const bc = new g.BroadcastChannel('chat');
	assert.equal(bc._name, 'chat@site-k');
	assert.equal(bc.name, 'chat');

	// LockManager: scopes request(), filters query(), and respects storageRedirects.
	const locks = new FakeLockManager();
	locks.request('db');
	assert.equal(lockCalls[0].name, 'db@site-k');
	assert.deepEqual(await locks.query(), {
		held: [{ name: 'a', mode: 'exclusive' }],
		pending: [{ name: 'p', mode: 'shared' }],
	});

	const handleLocks = new FakeLockManager();
	storageRedirects.set(handleLocks, [locks, 'fp-k']);
	handleLocks.request('shared');
	assert.equal(lockCalls[1].self, locks);
	assert.equal(lockCalls[1].name, 'shared@fp-k');
	assert.deepEqual(await handleLocks.query(), {
		held: [{ name: 'c', mode: 'exclusive' }],
		pending: [],
	});

	// Lock.prototype.name strips both site-k and fp-k.
	assert.equal(new FakeLock('a@site-k').name, 'a');
	assert.equal(new FakeLock('c@fp-k').name, 'c');
	assert.equal(new FakeLock('b@other-k').name, 'b@other-k');
});
