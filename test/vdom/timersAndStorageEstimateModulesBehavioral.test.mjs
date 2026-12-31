import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as TimersModule } from './src/inject/modules/Timers.ts';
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
				name: 'timers-storage-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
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
							rewriter: `export function modifyJS(code) { return '/*rw*/' + code; }`,
							trusted: `export function trustedScript(s) { return 'TS:' + s; }`,
							Proxy: `
								export default class ProxyModule {}
								export function ownerOf(obj) { return obj; }
							`,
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
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('TimersModule rewrites string callbacks, checks TrustedTypes/CSP, and passes functions through', async () => {
	const { TimersModule } = await loadModules();
	const calls = [];
	const g = {
		setTimeout(fn, ms) {
			calls.push(['setTimeout', fn, ms]);
			return 7;
		},
		setInterval(fn, ms) {
			calls.push(['setInterval', fn, ms]);
			return 8;
		},
	};
	let blockCsp = false;
	let blockTrusted = false;
	const client = {
		global: g,
		isWorker: false,
		baseURL: new URL('https://a.example/page'),
		config: {},
		trustedValue: (v) => (blockTrusted ? null : String(v)),
		codeEval: () => blockCsp,
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new TimersModule(client).apply();

	const cb = () => {};
	assert.equal(g.setTimeout(cb, 10), 7);
	assert.equal(calls[0][1], cb);

	assert.equal(g.setTimeout('alert(1)', 20), 7);
	assert.equal(calls[1][1], 'TS:/*rw*/alert(1)');

	blockCsp = true;
	assert.equal(g.setInterval('evil()', 30), 0);
	assert.equal(calls.length, 2);

	blockCsp = false;
	blockTrusted = true;
	assert.equal(g.setTimeout('blocked()', 40), 0);
	assert.equal(calls.length, 2);
});

test('StorageEstimateModule computes partition-scoped usageDetails and hooks deprecated quota APIs lazily', async () => {
	const { StorageEstimateModule, idbSizeParts, storageRedirects } =
		await loadModules();

	idbSizeParts.storageUsage = () => async () => [100, 0, 250];
	class FakeStorageManager {
		async estimate() {
			return { quota: 1000, usage: 600 };
		}
		async getDirectory() {
			return {};
		}
	}
	class FakeDeprecatedQuota {
		queryUsageAndQuota(ok) {
			ok(999, 9999);
		}
		requestQuota(bytes, ok) {
			ok(bytes);
		}
	}
	const storage = new FakeStorageManager();
	const deprecated = new FakeDeprecatedQuota();
	class FakeNavigator {}
	Object.defineProperties(FakeNavigator.prototype, {
		storage: { configurable: true, get: () => storage },
		webkitTemporaryStorage: { configurable: true, get: () => deprecated },
	});
	const nav = new FakeNavigator();
	const g = {
		StorageManager: FakeStorageManager,
		navigator: nav,
	};
	const client = {
		global: g,
		nativeKey: 'site-a',
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new StorageEstimateModule(client).apply();

	// left = 1000 - 600 = 400; usage = 100 + 0 + 250 = 350; quota = 750
	const est = await storage.estimate();
	assert.deepEqual(est, {
		quota: 750,
		usage: 350,
		usageDetails: { caches: 100, indexedDB: 250 },
	});

	// Storage Access handle redirect omits usageDetails
	const handleProxy = {};
	storageRedirects.set(handleProxy, [storage, 'first-party']);
	const handleEst =
		await FakeStorageManager.prototype.estimate.call(handleProxy);
	assert.deepEqual(handleEst, { quota: 750, usage: 350, usageDetails: {} });

	// Lazy deprecated quota API reports partition usage/quota and clamps grants
	const temp = nav.webkitTemporaryStorage;
	const [u, q] = await new Promise((resolve) =>
		temp.queryUsageAndQuota((usage, quota) => resolve([usage, quota])),
	);
	assert.equal(u, 350);
	assert.equal(q, 750);
	const granted = await new Promise((resolve) =>
		temp.requestQuota(9999, resolve),
	);
	assert.equal(granted, 750);
});
