import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadProxyHelpers() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					usePrototype,
					applyDescriptors,
					preparePrototype,
					cleanupPrototype,
				} from './src/inject/modules/Proxy.ts';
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
				name: 'proxy-stubs',
				setup(build) {
					const stubs = [
						[/extensions\/types$/, 'types'],
						[/functionSource$/, 'functionSource'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/nativeUtil$/, 'nativeUtil'],
						[/ownCollections$/, 'ownCollections'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							types: `export const RUNTIME_GLOBAL = '__rt';`,
							functionSource: `
								export const keepSourcesHere = () => {};
								export const originalSource = () => undefined;
							`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							nativeUtil: `
								export const isNative = () => true;
								export const nativeFunction = (n) => n;
							`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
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

test('usePrototype restores prototype before cleanup, hides shadowing own props, and rethrows errors', async () => {
	const { usePrototype, preparePrototype, cleanupPrototype } =
		await loadProxyHelpers();

	const realProto = { kind: 'real' };
	const hookProto = {
		kind: 'hook',
		setAttr() {
			return 'hook-set';
		},
	};
	const events = [];
	const el = Object.create(realProto);
	el.setAttr = () => 'page-set';
	el[preparePrototype] = function () {
		events.push(['prepare', Object.getPrototypeOf(this) === hookProto]);
	};
	el[cleanupPrototype] = function () {
		events.push([
			'cleanup',
			Object.getPrototypeOf(this) === realProto,
			this.setAttr(),
		]);
	};

	const res = usePrototype(el, hookProto, (target) => {
		events.push(['body', Object.getPrototypeOf(target) === hookProto]);
		return target.setAttr();
	});
	assert.equal(res, 'hook-set');
	assert.equal(Object.getPrototypeOf(el), realProto);
	assert.equal(el.setAttr(), 'page-set');
	assert.deepEqual(events, [
		['prepare', true],
		['body', true],
		['cleanup', true, 'page-set'],
	]);

	// Callback throw still restores prototype, hidden props, and runs cleanup.
	events.length = 0;
	assert.throws(
		() =>
			usePrototype(el, hookProto, () => {
				throw new RangeError('boom');
			}),
		RangeError,
	);
	assert.equal(Object.getPrototypeOf(el), realProto);
	assert.equal(el.setAttr(), 'page-set');
	assert.deepEqual(events, [
		['prepare', true],
		['cleanup', true, 'page-set'],
	]);
});

test('applyDescriptors skips lowercase event handler properties and preserves other descriptors', async () => {
	const { applyDescriptors } = await loadProxyHelpers();
	const from = {};
	Object.defineProperties(from, {
		onclick: {
			get() {
				throw new Error('must not invoke handler getter');
			},
			enumerable: true,
			configurable: true,
		},
		onpagereveal: {
			value: () => {},
			enumerable: true,
			configurable: true,
		},
		onCustom: {
			value: 'keep-uppercase',
			enumerable: true,
			configurable: true,
		},
		id: {
			value: 'keep-id',
			enumerable: true,
			configurable: true,
		},
	});
	const target = {};
	applyDescriptors(target, from);
	assert.equal('onclick' in target, false);
	assert.equal('onpagereveal' in target, false);
	assert.equal(target.onCustom, 'keep-uppercase');
	assert.equal(target.id, 'keep-id');
});
