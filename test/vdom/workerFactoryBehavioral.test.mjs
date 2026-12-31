import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkerFactory() {
	const stubs = {
		'../Client': `
			export const factoryCalls = [];
			export function createClientFactory(ClientCtor, setup) {
				factoryCalls.push({ ClientCtor, setup });
				return function createWorkerClient(config) {
					const added = [];
					const client = {
						config,
						added,
						addModule(mod) {
							added.push(mod);
						},
					};
					setup(client);
					return client;
				};
			}
		`,
		'../modules': `
			export const baseModuleCalls = [];
			export default function baseModules(client, identity) {
				baseModuleCalls.push({ client, identity });
				client.added.push('baseModules:' + identity);
			}
		`,
		'../modules/NavigatorIdentity': `export default 'NavigatorIdentityModule';`,
		'./Client': `export default class WorkerClient {}`,
		'./modules/EncodedTransform': `export default 'EncodedTransformModule';`,
		'./modules/FontFace': `export default 'WorkerFontFaceModule';`,
		'./modules/ImportScripts': `export default 'ImportScriptsModule';`,
		'./modules/Location': `export default 'WorkerLocationModule';`,
		'./modules/Permissions': `export default 'WorkerPermissionsModule';`,
		'./modules/ServiceWorkerGlobal': `export default 'ServiceWorkerGlobalModule';`,
		'./modules/XMLHttpRequest': `export default 'XMLHttpRequestModule';`,
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/worker/worker.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-worker-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('src/inject/worker/worker.ts wires baseModules and all 7 worker modules in order', async () => {
	const { default: createWorkerClient } = await loadWorkerFactory();
	assert.equal(typeof createWorkerClient, 'function');

	const client = createWorkerClient({ directory: '/stomp/abc/' });
	assert.deepEqual(client.config, { directory: '/stomp/abc/' });
	assert.deepEqual(client.added, [
		'baseModules:NavigatorIdentityModule',
		'ImportScriptsModule',
		'WorkerLocationModule',
		'XMLHttpRequestModule',
		'WorkerPermissionsModule',
		'EncodedTransformModule',
		'WorkerFontFaceModule',
		'ServiceWorkerGlobalModule',
	]);
});
