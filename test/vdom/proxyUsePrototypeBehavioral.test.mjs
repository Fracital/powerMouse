import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadProxyModule() {
	const stubs = {
		'../Client': 'export default class Client {}',
		'../Module': 'export default class Module {}',
		'../nativeUtil':
			'export function isNative() { return false; } export function nativeFunction(fn) { return fn; }',
		'../ownCollections':
			'export class LazyWeakMap { constructor() { this.m = new WeakMap(); } get(k) { return this.m.get(k); } set(k, v) { return this.m.set(k, v); } }',
		'../../functionSource':
			'export function keepSourcesHere() {} export function originalSource() { return null; }',
		'../../extensions/types': 'export const RUNTIME_GLOBAL = "__extRuntime";',
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/modules/Proxy.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		banner: {
			js: `
				const reflectApply = Reflect.apply;
				const reflectDefineProperty = Reflect.defineProperty;
				const reflectDeleteProperty = Reflect.deleteProperty;
				const reflectGetOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
				const reflectGetPrototypeOf = Reflect.getPrototypeOf;
				const reflectOwnKeys = Reflect.ownKeys;
				const reflectSetPrototypeOf = Reflect.setPrototypeOf;
			`,
		},
		plugins: [
			{
				name: 'stub-proxy-deps',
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

test('usePrototype swaps prototype, hides colliding configurable own props, and restores before cleanup', async () => {
	const { usePrototype, preparePrototype, cleanupPrototype } =
		await loadProxyModule();

	const order = [];
	const realProto = { kind: 'real' };
	const hookProto = {
		kind: 'hook',
		getVal() {
			return 'from-hook';
		},
		[preparePrototype]() {
			order.push(`prepare:${Object.getPrototypeOf(this).kind}`);
		},
		[cleanupPrototype]() {
			order.push(
				`cleanup:${Object.getPrototypeOf(this).kind}:${this.getVal()}`,
			);
		},
	};

	const target = Object.create(realProto);
	target.getVal = () => 'from-own';
	Object.defineProperty(target, 'locked', {
		value: 'stay',
		configurable: false,
	});
	hookProto.locked = 'hook-locked';

	const result = usePrototype(target, hookProto, (obj) => {
		order.push(`cb:${obj.getVal()}:${obj.locked}`);
		return 42;
	});

	assert.equal(result, 42);
	assert.equal(Object.getPrototypeOf(target), realProto);
	assert.equal(target.getVal(), 'from-own');
	assert.equal(target.locked, 'stay');
	assert.deepEqual(order, [
		'prepare:hook',
		'cb:from-hook:stay',
		'cleanup:real:from-own',
	]);
});

test('usePrototype restores prototype and hidden props even when callback throws', async () => {
	const { usePrototype, cleanupPrototype } = await loadProxyModule();
	const realProto = { kind: 'real' };
	let cleanupProto = null;
	const hookProto = {
		kind: 'hook',
		fn() {
			return 'hook';
		},
		[cleanupPrototype]() {
			cleanupProto = Object.getPrototypeOf(this);
		},
	};

	const target = Object.create(realProto);
	target.fn = () => 'own';
	const boom = new Error('boom');

	assert.throws(
		() =>
			usePrototype(target, hookProto, () => {
				throw boom;
			}),
		(err) => err === boom,
	);
	assert.equal(cleanupProto, realProto);
	assert.equal(Object.getPrototypeOf(target), realProto);
	assert.equal(target.fn(), 'own');
});

test('usePrototype does not hide own properties on interface prototypes', async () => {
	const { usePrototype } = await loadProxyModule();
	function FakeInterface() {}
	const proto = FakeInterface.prototype;
	const initialKeys = Reflect.ownKeys(proto);
	const hookProto = { constructor: function Other() {} };

	usePrototype(proto, hookProto, () => {
		assert.equal(proto.constructor, FakeInterface);
	});
	assert.deepEqual(Reflect.ownKeys(proto), initialKeys);
	assert.equal(Object.getPrototypeOf(proto), Object.prototype);
});
