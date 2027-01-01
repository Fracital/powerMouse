import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLegacyFileSystem() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as LegacyFileSystemModule } from './src/inject/modules/LegacyFileSystem.ts';`,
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
				name: 'stub-lfs-deps',
				setup(build) {
					const stubs = new Map([
						['../Client', `export default class Client {}`],
						[
							'../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['./Proxy', `export default class ProxyModule {}`],
						[
							'../legacyFileSystemParts',
							`export const legacyFileSystemParts = {
								partition: () => (client, _pm, resolve) => ({
									webkitRequestFileSystem: (_t, _that, args) => ({ kind: 'req', resolve: typeof resolve, args, client }),
									webkitResolveLocalFileSystemURL: (_t, _that, args) => ({ kind: 'res', args }),
								}),
								drop: () => (global, req, key, profile, done) => {
									global.__dropped = { reqType: typeof req, key, profile };
									done();
								},
							};`,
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

test('LegacyFileSystemModule wraps entry points lazily and calls drop() with native request handle', async () => {
	const { LegacyFileSystemModule } = await loadLegacyFileSystem();

	const origReq = () => 'native-req';
	const origRes = () => 'native-res';
	const win = {
		webkitRequestFileSystem: origReq,
		webkitResolveLocalFileSystemURL: origRes,
	};
	const client = {
		profile: 'tor',
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: win,
	};

	const mod = new LegacyFileSystemModule(client);
	mod.apply();

	const r1 = win.webkitRequestFileSystem(0, 1024);
	assert.equal(r1.kind, 'req');
	assert.equal(r1.resolve, 'function');
	assert.deepEqual(r1.args, [0, 1024]);

	const r2 = win.webkitResolveLocalFileSystemURL('filesystem:https://a.test/');
	assert.equal(r2.kind, 'res');

	let doneCalled = false;
	mod.drop('site-key-1', () => {
		doneCalled = true;
	});
	assert.equal(doneCalled, true);
	assert.deepEqual(win.__dropped, {
		reqType: 'function',
		key: 'site-key-1',
		profile: 'tor',
	});
});
