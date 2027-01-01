import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadIndexedDbModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as IndexedDBModule } from './src/inject/modules/IndexedDB.ts';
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
				name: 'idb-mod-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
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

test('IndexedDBModule scopes open/deleteDatabase, filters databases(), and strips suffix on IDBDatabase.name', async () => {
	const { IndexedDBModule, storageRedirects } = await loadIndexedDbModule();
	const calls = [];
	class FakeIDBFactory {
		open(name, version) {
			calls.push({ op: 'open', self: this, name, version });
			return { name, version };
		}
		deleteDatabase(name) {
			calls.push({ op: 'delete', self: this, name });
			return { name };
		}
		async databases() {
			return [
				{ name: 'app@site-k', version: 2 },
				{ name: 'other@other-k', version: 1 },
				{ name: 'first@fp-k', version: 3 },
				{ name: undefined, version: 1 },
			];
		}
	}
	class FakeIDBDatabase {
		constructor(rawName) {
			this._rawName = rawName;
		}
		get name() {
			return this._rawName;
		}
	}
	const proxyModule = {
		wrapFunction: (target, handler) =>
			function (...args) {
				return handler(target, this, args);
			},
	};
	const client = {
		nativeKey: 'site-k',
		firstPartyNativeKey: 'fp-k',
		global: {
			IDBFactory: FakeIDBFactory,
			IDBDatabase: FakeIDBDatabase,
		},
		getModule: () => proxyModule,
	};
	new IndexedDBModule(client).apply();

	const factory = new FakeIDBFactory();
	factory.open('store', 3);
	factory.open(123);
	factory.deleteDatabase('store');
	// Zero-arg call does not fabricate 'undefined@site-k'.
	factory.open();
	assert.deepEqual(
		calls.map((c) => [c.op, c.name, c.version]),
		[
			['open', 'store@site-k', 3],
			['open', '123@site-k', undefined],
			['delete', 'store@site-k', undefined],
			['open', undefined, undefined],
		],
	);

	assert.deepEqual(await factory.databases(), [{ name: 'app', version: 2 }]);

	// Redirected Storage Access handle scopes to first-party key and receiver.
	const handleFactory = new FakeIDBFactory();
	storageRedirects.set(handleFactory, [factory, 'fp-k']);
	handleFactory.open('shared', 1);
	assert.equal(calls.at(-1).self, factory);
	assert.equal(calls.at(-1).name, 'shared@fp-k');
	assert.deepEqual(await handleFactory.databases(), [
		{ name: 'first', version: 3 },
	]);

	// IDBDatabase.name strips both nativeKey and firstPartyNativeKey.
	assert.equal(new FakeIDBDatabase('app@site-k').name, 'app');
	assert.equal(new FakeIDBDatabase('first@fp-k').name, 'first');
	assert.equal(new FakeIDBDatabase('foreign@other').name, 'foreign@other');
});
