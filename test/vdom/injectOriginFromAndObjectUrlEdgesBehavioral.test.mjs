import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadOriginFromModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as OriginFromModule } from './src/inject/modules/OriginFrom.ts';
				export { originFromParts } from './src/inject/originFromParts';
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
				name: 'origin-from-mod-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/originFromParts$/, 'originFromParts'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							originFromParts: `export const originFromParts = { answer: null };`,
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

test('OriginFromModule skips when Origin.from is missing and lazily builds answer handler once', async () => {
	const { OriginFromModule, originFromParts } = await loadOriginFromModule();
	const proxyModule = {
		wrapFunction: (target, handler) =>
			function (...args) {
				return handler(target, this, args);
			},
	};

	// Missing Origin or non-function Origin.from is a safe no-op.
	assert.doesNotThrow(() =>
		new OriginFromModule({ global: {}, getModule: () => proxyModule }).apply(),
	);
	const badOrigin = { from: 'not-a-fn' };
	new OriginFromModule({
		global: { Origin: badOrigin },
		getModule: () => proxyModule,
	}).apply();
	assert.equal(badOrigin.from, 'not-a-fn');

	// With Origin.from present, part factory runs only on first call and is cached.
	let factoryCalls = 0;
	let handlerCalls = 0;
	const nativeFrom = function (v) {
		return { native: v };
	};
	const FakeOrigin = { from: nativeFrom };
	originFromParts.answer = () => (client, native, originClass) => {
		factoryCalls++;
		assert.equal(native, nativeFrom);
		assert.equal(originClass, FakeOrigin);
		assert.equal(client.tag, 'c1');
		return (target, that, args) => {
			handlerCalls++;
			return { wrapped: target.call(that, args[0]) };
		};
	};

	new OriginFromModule({
		tag: 'c1',
		global: { Origin: FakeOrigin },
		getModule: () => proxyModule,
	}).apply();
	assert.equal(factoryCalls, 0);
	assert.deepEqual(FakeOrigin.from('https://a.example'), {
		wrapped: { native: 'https://a.example' },
	});
	assert.deepEqual(FakeOrigin.from('https://b.example'), {
		wrapped: { native: 'https://b.example' },
	});
	assert.equal(factoryCalls, 1);
	assert.equal(handlerCalls, 2);
});
