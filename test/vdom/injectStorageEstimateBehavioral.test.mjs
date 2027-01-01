import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStorageEstimate() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as StorageEstimateModule } from './src/inject/modules/StorageEstimate.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-se-deps',
				setup(build) {
					const stubs = new Map([
						['../Client', `export default class Client {}`],
						[
							'../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['./Proxy', `export default class ProxyModule {}`],
						[
							'../idbSizeParts',
							`export const idbSizeParts = {
								storageUsage: () => async (_n, _g, _t, key) =>
									key === 'handle-key' ? [100, 0, 50] : [200, 40, 0],
							};`,
						],
						[
							'../storageRedirect',
							`export const storageRedirects = new WeakMap();`,
						],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('StorageEstimateModule computes partitioned quota and usageDetails with only active buckets', async () => {
	const { StorageEstimateModule } = await loadStorageEstimate();

	class FakeStorageManager {
		async estimate() {
			return { quota: 10000, usage: 4000 };
		}
		async getDirectory() {
			return {};
		}
	}

	const client = {
		nativeKey: 'site-a',
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			StorageManager: FakeStorageManager,
			navigator: {},
		},
	};

	new StorageEstimateModule(client).apply();

	const mgr = new FakeStorageManager();
	const result = await mgr.estimate();
	// left = max(0, 10000 - 4000) = 6000; usage = 200 + 40 + 0 = 240.
	assert.deepEqual(result, {
		quota: 6240,
		usage: 240,
		usageDetails: { caches: 200, fileSystem: 40 },
	});
});
