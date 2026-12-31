import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ReflectionModule } from './src/inject/modules/Reflection.ts';
				export { accessHolders } from './src/inject/modules/Access';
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
				name: 'reflection-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/Client$/, 'Client'],
						[/\.\.\/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/windowArrayParts$/, 'windowArrayParts'],
						[/\.\/Access$/, 'Access'],
						[/modules\/Access$/, 'Access'],
						[/\.\/Proxy$/, 'Proxy'],
						[/^stomp:rewriter-lib$/, 'rewriterLib'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `
								export class OwnWeakSet extends WeakSet {}
								export class LazyMap extends Map {}
								export class LazySet extends Set {}
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							windowArrayParts: `export const windowArrayParts = { make: null };`,
							Access: `export const accessHolders = new WeakSet();`,
							Proxy: `export default class ProxyModule {}`,
							rewriterLib: `export default '';`,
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
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeFakeGlobal() {
	function FakeObject() {}
	Object.assign(FakeObject, {
		prototype: Object.prototype,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		getOwnPropertyDescriptors: Object.getOwnPropertyDescriptors,
		assign: Object.assign,
		entries: Object.entries,
		values: Object.values,
		keys: Object.keys,
		getOwnPropertyNames: Object.getOwnPropertyNames,
		getOwnPropertySymbols: Object.getOwnPropertySymbols,
		prototype_hasOwn: Object.prototype.hasOwnProperty,
	});
	const FakeReflect = {
		getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
		get: Reflect.get,
		set: Reflect.set,
		has: Reflect.has,
		ownKeys: Reflect.ownKeys,
	};
	class FakeArray extends Array {}
	FakeArray.from = Array.from;

	const win = {
		Object: FakeObject,
		Reflect: FakeReflect,
		Array: FakeArray,
		Function,
		document: {},
		$acc: 'secret-acc',
		$cli: 'secret-cli',
		$gp: 'secret-gp',
		$gn: 'secret-gn',
		publicProp: 'raw-public',
	};
	let rawLoc = 'raw-loc';
	Object.defineProperty(win, 'location', {
		configurable: true,
		enumerable: true,
		get() {
			return rawLoc;
		},
		set(v) {
			rawLoc = v;
		},
	});
	Object.defineProperty(win, 'top', {
		configurable: true,
		enumerable: true,
		get() {
			return 'raw-top';
		},
	});
	win.window = win;
	return win;
}

test('ReflectionModule hides helper keys, spoofs unforgeable descriptors, resolves lazyGlobals, and routes writes', async () => {
	const { ReflectionModule, accessHolders } = await loadModule();

	const getCalls = [];
	const setCalls = [];
	let lazyResolved = 0;
	const win = makeFakeGlobal();

	const client = {
		isDOM: false,
		global: win,
		names: {
			access: '$acc',
			client: '$cli',
			globalProxy: '$gp',
			globalName: '$gn',
		},
		accessApi: {
			get(value, key) {
				getCalls.push([key, value]);
				if (key === 'location') return 'spoofed-location';
				if (key === 'top') return 'spoofed-top';
				if (key === 'publicProp') return 'wrapped-public';
				return value;
			},
			set2(target, key, _operate, value) {
				setCalls.push([key, value, target === win]);
			},
		},
		lazyGlobals: new Map([
			[
				'LazyApi',
				() => {
					lazyResolved++;
					win.LazyApi = 'resolved-lazy';
				},
			],
		]),
		globalKeyAfter: new Map(),
		getModule: () => proxyModule,
	};

	// Suppress applyWindowChildren (worker scope has no window children)
	const mod = new ReflectionModule(client);
	mod.applyWindowChildren = () => {};
	mod.apply();

	// Helper names hidden from getOwnPropertyDescriptor
	assert.equal(win.Object.getOwnPropertyDescriptor(win, '$acc'), undefined);
	assert.equal(win.Reflect.getOwnPropertyDescriptor(win, '$cli'), undefined);

	// accessHolders hides names.access
	const holder = { $acc: 'api-obj', keep: 1 };
	accessHolders.add(holder);
	assert.equal(win.Object.getOwnPropertyDescriptor(holder, '$acc'), undefined);
	assert.equal(win.Object.getOwnPropertyDescriptor(holder, 'keep').value, 1);
	const holderDescs = win.Object.getOwnPropertyDescriptors(holder);
	assert.equal('$acc' in holderDescs, false);
	assert.equal('keep' in holderDescs, true);

	// lazyGlobals resolves on getOwnPropertyDescriptor
	const lazyDesc = win.Object.getOwnPropertyDescriptor(win, 'LazyApi');
	assert.equal(lazyResolved, 1);
	assert.equal(lazyDesc.value, 'resolved-lazy');

	// Unforgeable descriptors spoof get and route set through accessApi.set2
	const topDesc = win.Object.getOwnPropertyDescriptor(win, 'top');
	assert.equal(topDesc.get.call(win), 'spoofed-top');
	const locDesc = win.Reflect.getOwnPropertyDescriptor(win, 'location');
	assert.equal(locDesc.get.call(win), 'spoofed-location');
	locDesc.set.call(win, 'https://next.test/');
	assert.deepEqual(setCalls[0], ['location', 'https://next.test/', true]);

	// getOwnPropertyDescriptors omits hidden keys and spoofs unforgeables
	const descs = win.Object.getOwnPropertyDescriptors(win);
	assert.equal('$acc' in descs, false);
	assert.equal('$cli' in descs, false);
	assert.equal(descs.top.get.call(win), 'spoofed-top');

	// Reflect.get routes through accessApi.get
	assert.equal(win.Reflect.get(win, 'location'), 'spoofed-location');

	// Reflect.set routes window location writes through accessApi.set2
	assert.equal(win.Reflect.set(win, 'location', 'https://r.test/'), true);
	assert.deepEqual(setCalls[1], ['location', 'https://r.test/', true]);

	// Object.assign routes location writes to window-like target
	const dest = {};
	win.Object.assign(dest, { a: 1 }, win);
	assert.equal(dest.a, 1);
	assert.equal(dest.publicProp, 'wrapped-public');

	// Object.entries / Object.values route window values through accessApi.get
	const entries = win.Object.entries(win);
	const locEntry = entries.find(([k]) => k === 'location');
	assert.deepEqual(locEntry, ['location', 'spoofed-location']);
	const values = win.Object.values(win);
	assert.equal(values.includes('spoofed-location'), true);
	assert.equal(values.includes('raw-loc'), false);
});
