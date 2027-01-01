import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WebTransportModule } from './src/inject/modules/WebTransport.ts';
				export { webTransportParts } from './src/inject/webTransportParts';
				export { default as LegacyFileSystemModule } from './src/inject/modules/LegacyFileSystem.ts';
				export { legacyFileSystemParts } from './src/inject/legacyFileSystemParts';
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
				name: 'wt-lfs-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/webTransportParts$/, 'webTransportParts'],
						[/legacyFileSystemParts$/, 'legacyFileSystemParts'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							webTransportParts: `export const webTransportParts = { standIn: null };`,
							legacyFileSystemParts: `export const legacyFileSystemParts = { partition: null, drop: null };`,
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
	wrapFunction: (target, handler, isCtor) =>
		function (...args) {
			return handler(target, this, args, isCtor ? new.target : undefined);
		},
};

test('WebTransportModule skips insecure contexts and lazily initializes standIn once', async () => {
	const { WebTransportModule, webTransportParts } = await loadModules();
	const insecureGlobal = {};
	new WebTransportModule({
		global: insecureGlobal,
		getModule: () => proxyModule,
	}).apply();
	assert.equal('WebTransport' in insecureGlobal, false);

	let factoryCalls = 0;
	let seenArgs = null;
	let seenNewTarget = null;
	class NativeWT {}
	const g = { WebTransport: NativeWT };
	webTransportParts.standIn = () => (client, native, pm) => {
		factoryCalls++;
		assert.equal(client.id, 'c1');
		assert.equal(native, NativeWT);
		assert.equal(pm, proxyModule);
		return (args, newTarget) => {
			seenArgs = args;
			seenNewTarget = newTarget;
			return { session: args[0] };
		};
	};

	new WebTransportModule({
		id: 'c1',
		global: g,
		getModule: () => proxyModule,
	}).apply();
	assert.equal(factoryCalls, 0);

	const s1 = new g.WebTransport('https://wt.example/1');
	const s2 = new g.WebTransport('https://wt.example/2');
	assert.deepEqual(s1, { session: 'https://wt.example/1' });
	assert.deepEqual(s2, { session: 'https://wt.example/2' });
	assert.deepEqual(seenArgs, ['https://wt.example/2']);
	assert.equal(seenNewTarget, g.WebTransport);
	assert.equal(factoryCalls, 1);
});

test('LegacyFileSystemModule lazily partitions entry points and handles drop() with and without native', async () => {
	const { LegacyFileSystemModule, legacyFileSystemParts } = await loadModules();

	// Without webkitRequestFileSystem, drop() invokes done immediately.
	const emptyMod = new LegacyFileSystemModule({
		global: {},
		getModule: () => proxyModule,
	});
	emptyMod.apply();
	let doneCalled = 0;
	emptyMod.drop('k1', () => doneCalled++);
	assert.equal(doneCalled, 1);

	let partCalls = 0;
	const nativeReq = () => 'native-req';
	const nativeRes = () => 'native-res';
	legacyFileSystemParts.partition = () => (client, pm, resolve) => {
		partCalls++;
		assert.equal(client.profile, 'p1');
		assert.equal(pm, proxyModule);
		assert.equal(resolve, nativeRes);
		return {
			webkitRequestFileSystem: (_t, _that, args) => `req:${args[0]}`,
			webkitResolveLocalFileSystemURL: (_t, _that, args) => `res:${args[0]}`,
		};
	};
	let dropSeen = null;
	legacyFileSystemParts.drop = () => (global, req, key, profile, done) => {
		dropSeen = { global, req, key, profile };
		done();
	};

	const g = {
		webkitRequestFileSystem: nativeReq,
		webkitResolveLocalFileSystemURL: nativeRes,
	};
	const mod = new LegacyFileSystemModule({
		profile: 'p1',
		global: g,
		getModule: () => proxyModule,
	});
	mod.apply();
	assert.equal(partCalls, 0);

	assert.equal(g.webkitRequestFileSystem(1), 'req:1');
	assert.equal(g.webkitResolveLocalFileSystemURL('fs:x'), 'res:fs:x');
	assert.equal(partCalls, 1);

	mod.drop('site-k', () => doneCalled++);
	assert.equal(doneCalled, 2);
	assert.deepEqual(dropSeen, {
		global: g,
		req: nativeReq,
		key: 'site-k',
		profile: 'p1',
	});
});
