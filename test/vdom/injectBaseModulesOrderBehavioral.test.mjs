import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBaseModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { default as baseModules } from './src/inject/modules.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'base-modules-stubs',
				setup(build) {
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'Client',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\/modules\// }, (args) => ({
						path: args.path.slice('./modules/'.length),
						namespace: 'modstub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						loader: 'js',
						contents: `export default class Client {}`,
					}));
					build.onLoad({ filter: /.*/, namespace: 'modstub' }, (args) => ({
						loader: 'js',
						contents: `export default class ${args.path}Module { static label = ${JSON.stringify(args.path)}; }`,
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('baseModules: enforces registration order and conditional identity module', async () => {
	const { baseModules } = await loadBaseModules();
	class FakeIdentity {
		static label = 'Identity';
	}

	const collect = (configuredUserAgent, identity) => {
		const added = [];
		baseModules(
			{
				configuredUserAgent,
				addModule(ctor) {
					added.push(ctor.label);
				},
			},
			identity,
		);
		return added;
	};

	// Without identity or configuredUserAgent: 22 modules, no Identity.
	const defaultOrder = collect('', FakeIdentity);
	assert.equal(defaultOrder.length, 22);
	assert.equal(new Set(defaultOrder).size, 22);
	assert.equal(defaultOrder.includes('Identity'), false);
	assert.equal(defaultOrder[0], 'Proxy');
	assert.equal(defaultOrder.at(-1), 'Console');

	// Ordering invariants documented in src/inject/modules.ts.
	assert.ok(
		defaultOrder.indexOf('StorageEstimate') < defaultOrder.indexOf('IndexedDB'),
	);
	assert.ok(
		defaultOrder.indexOf('StorageEstimate') < defaultOrder.indexOf('Partition'),
	);
	assert.ok(
		defaultOrder.indexOf('ResourceBuffer') < defaultOrder.indexOf('Unroute'),
	);

	// configuredUserAgent without identity ctor still omits Identity.
	assert.equal(collect('CustomUA/1.0', undefined).length, 22);

	// Both configuredUserAgent and identity ctor insert Identity right after Proxy.
	const withIdentity = collect('CustomUA/1.0', FakeIdentity);
	assert.equal(withIdentity.length, 23);
	assert.equal(withIdentity[0], 'Proxy');
	assert.equal(withIdentity[1], 'Identity');
});
