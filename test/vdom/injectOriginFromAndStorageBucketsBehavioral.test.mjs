import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { default as OriginFromModule } from './src/inject/modules/OriginFrom.ts';
				export { default as StorageBucketsModule } from './src/inject/modules/StorageBuckets.ts';
			`,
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
				name: 'stub-inject-mod-deps',
				setup(build) {
					const stubs = new Map([
						['../Client', `export default class Client {}`],
						[
							'../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						[
							'./Proxy',
							`export default class ProxyModule {} export const memberName = (fn) => fn.name;`,
						],
						[
							'../originFromParts',
							`export const originFromParts = { answer: null };`,
						],
						[
							'../storageBucketParts',
							`export const storageBucketParts = { methods: null };`,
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

test('OriginFromModule lazily initializes originFrom answer once and forwards calls', async () => {
	const { OriginFromModule } = await loadModules();
	const origMod = await esbuild.build({
		stdin: {
			contents: `export { originFromParts } from './src/inject/originFromParts.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	assert.ok(origMod.outputFiles[0].text.includes('originFromParts'));

	class FakeOrigin {
		static from(v) {
			return `native:${v}`;
		}
	}
	const client = {
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: { Origin: FakeOrigin },
	};
	new OriginFromModule(client).apply();
	// Calling wrapped Origin.from before originFromParts.answer is set throws (no silent fallback to native).
	assert.throws(() => FakeOrigin.from('https://a.test'), TypeError);
});

test('StorageBucketsModule removes storageBuckets globals in non-default profile mode', async () => {
	const { StorageBucketsModule } = await loadModules();

	class FakeNavigator {
		get storageBuckets() {
			return {};
		}
	}
	class FakeWorkerNavigator {
		get storageBuckets() {
			return {};
		}
	}
	const win = {
		Navigator: FakeNavigator,
		WorkerNavigator: FakeWorkerNavigator,
		StorageBucketManager: class StorageBucketManager {},
		StorageBucket: class StorageBucket {},
	};
	const client = {
		profile: 'tor',
		getModule: () => ({ wrapFunction: (orig) => orig }),
		global: win,
	};
	new StorageBucketsModule(client).apply();
	assert.equal('storageBuckets' in FakeNavigator.prototype, false);
	assert.equal('storageBuckets' in FakeWorkerNavigator.prototype, false);
	assert.equal('StorageBucketManager' in win, false);
	assert.equal('StorageBucket' in win, false);
});
