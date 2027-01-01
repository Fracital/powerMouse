import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadAccessModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as AccessModule,
					setGlobalProxy,
					accessHolders,
				} from './src/inject/modules/Access.ts';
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
				name: 'access-stubs',
				setup(build) {
					const stubs = [
						[/functionSource$/, 'functionSource'],
						[/rewriteHTML$/, 'rewriteHTML'],
						[/routeURL$/, 'routeURL'],
						[/scriptRoutes$/, 'scriptRoutes'],
						[/StompURL$/, 'StompURL'],
						[/Client$/, 'Client'],
						[/errorMessages$/, 'errorMessages'],
						[/Module$/, 'Module'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/positionParts$/, 'positionParts'],
						[/requestVerdict$/, 'requestVerdict'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/\.\/Proxy$/, 'Proxy'],
						[/\.\/Unroute$/, 'Unroute'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							functionSource: `
								export const kept = [];
								export const keepEmbedded = () => {};
								export const keepFunction = (v) => { kept.push(v); };
							`,
							rewriteHTML: `export const routeHTML = (html) => html;`,
							routeURL: `export const routeRefused = () => '';`,
							scriptRoutes: `
								export const isBareSpecifier = () => false;
								export const MODULE_PREFIX_ROUTE = '/mod/';
								export const routeImport = (u) => u;
							`,
							StompURL: `export default class StompURL { constructor(u) { this.href = String(u); } }`,
							Client: `export default class Client {}`,
							errorMessages: `export default {};`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							nativeErrors: `export const failsToParse = () => false;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class OwnWeakSet extends WeakSet {}
							`,
							positionParts: `export const keepPositions = () => {};`,
							requestVerdict: `export const requestRefused = () => null;`,
							rewriter: `export const modifyJS = (code) => code;`,
							trusted: `export const trustedScript = (s) => s;`,
							Proxy: `
								export default class ProxyModule {}
							`,
							Unroute: `
								export const routedPrefix = () => '';
								export const unrouteText = (s) => s;
								export const unrouteURL = (u) => u;
							`,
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

test('setGlobalProxy defines non-enumerable configurable writable proxy and name tags', async () => {
	const { setGlobalProxy, accessHolders } = await loadAccessModule();
	const target = {};
	const proxy = { kind: 'proxy' };
	const names = { globalProxy: '$gp', globalName: '$gn' };

	setGlobalProxy(target, 'eval', proxy, names);

	assert.equal(Object.keys(target).length, 0);
	assert.deepEqual(Object.getOwnPropertyDescriptor(target, '$gp'), {
		value: proxy,
		configurable: true,
		writable: true,
		enumerable: false,
	});
	assert.deepEqual(Object.getOwnPropertyDescriptor(target, '$gn'), {
		value: 'eval',
		configurable: true,
		writable: true,
		enumerable: false,
	});

	// accessHolders tracks realms without leaking keys.
	const holder = {};
	assert.equal(accessHolders.has(holder), false);
	accessHolders.add(holder);
	assert.equal(accessHolders.has(holder), true);
});
