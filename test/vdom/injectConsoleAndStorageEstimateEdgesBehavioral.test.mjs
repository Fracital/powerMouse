import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ConsoleModule } from './src/inject/modules/Console.ts';
				export { default as StorageEstimateModule } from './src/inject/modules/StorageEstimate.ts';
				export { idbSizeParts } from './src/inject/idbSizeParts';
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
				name: 'console-est-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/\.\/Proxy$/, 'Proxy'],
						[/idbSizeParts$/, 'idbSizeParts'],
						[/storageRedirect$/, 'storageRedirect'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							idbSizeParts: `export const idbSizeParts = { storageUsage: null };`,
							storageRedirect: `export const storageRedirects = new WeakMap();`,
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
	wrapFunction: (target, handler) =>
		function (...args) {
			return handler(target, this, args);
		},
};

test('ConsoleModule turns console.clear into a no-op and tolerates missing console', async () => {
	const { ConsoleModule } = await loadModules();
	new ConsoleModule({
		global: {},
		getModule: () => proxyModule,
	}).apply();

	let cleared = 0;
	const logFn = () => 'log';
	const fakeConsole = {
		clear: () => {
			cleared++;
		},
		log: logFn,
	};
	new ConsoleModule({
		global: { console: fakeConsole },
		getModule: () => proxyModule,
	}).apply();

	assert.equal(fakeConsole.clear(), undefined);
	assert.equal(cleared, 0);
	assert.equal(fakeConsole.log, logFn);
});

test('StorageEstimateModule computes partitioned quota/usageDetails and omits details for handles', async () => {
	const { StorageEstimateModule, idbSizeParts, storageRedirects } =
		await loadModules();

	let seenKey = null;
	idbSizeParts.storageUsage = () => async (_n, _g, _t, key) => {
		seenKey = key;
		return [100, 0, 250];
	};

	let realEstimate = { quota: 1000, usage: 600 };
	class FakeStorageManager {
		async estimate() {
			return realEstimate;
		}
	}
	const fakeNav = Object.create(
		Object.defineProperties(
			{},
			{
				storage: { get: () => new FakeStorageManager() },
			},
		),
	);
	const client = {
		nativeKey: 'site-key',
		global: {
			StorageManager: FakeStorageManager,
			navigator: fakeNav,
		},
		getModule: () => proxyModule,
	};
	new StorageEstimateModule(client).apply();

	const mgr = new FakeStorageManager();
	const res = await mgr.estimate();
	assert.equal(seenKey, 'site-key');
	assert.deepEqual(res, {
		quota: 750, // left (1000-600=400) + usage (100+0+250=350)
		usage: 350,
		usageDetails: { caches: 100, indexedDB: 250 },
	});

	// Clamps left to 0 when real.usage > real.quota and omits usageDetails for Storage Access handles.
	realEstimate = { quota: 200, usage: 500 };
	const handleMgr = new FakeStorageManager();
	storageRedirects.set(handleMgr, [mgr, 'first-party-key']);
	const handleRes = await handleMgr.estimate();
	assert.equal(seenKey, 'first-party-key');
	assert.deepEqual(handleRes, {
		quota: 350,
		usage: 350,
		usageDetails: {},
	});
});
