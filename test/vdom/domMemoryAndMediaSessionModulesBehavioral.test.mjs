import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as MemoryModule } from './src/inject/dom/modules/Memory.ts';
				export { default as MediaSessionModule } from './src/inject/dom/modules/MediaSession.ts';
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
				name: 'memory-media-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								export function deferred(name) {
									if (name === 'routedArtwork') {
										return (_c, list) => list.map((item) => ({ ...item, src: 'routed:' + item.src }));
									}
									if (name === 'artworkView') {
										return (_c, list) => Object.freeze(list.map((item) => ({ ...item, src: item.src.replace(/^routed:/, '') })));
									}
									throw new Error('unexpected deferred: ' + name);
								}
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

const proxyModule = {
	wrapFunction(native, wrap, isCtor) {
		if (isCtor) {
			return new Proxy(native, {
				construct: (t, args, newTarget) => wrap(t, undefined, args, newTarget),
			});
		}
		return function (...args) {
			return wrap(native, this, args);
		};
	},
};

test('MemoryModule isolates usedJSHeapSize/totalJSHeapSize per site with shared top registry and 50ms cache', async () => {
	const { MemoryModule } = await loadModules();
	const raw = { used: 100_000_000, total: 150_000_000 };
	class FakeMemoryInfo {
		get usedJSHeapSize() {
			if (!(this instanceof FakeMemoryInfo))
				throw new TypeError('Illegal invocation');
			return raw.used;
		}
		get totalJSHeapSize() {
			if (!(this instanceof FakeMemoryInfo))
				throw new TypeError('Illegal invocation');
			return raw.total;
		}
	}
	const mem = new FakeMemoryInfo();
	class FakePerformance {
		get memory() {
			return mem;
		}
	}
	const perf = new FakePerformance();
	const topClient = {};
	const proxiedTop = { __stomp: topClient };
	const makeClient = (siteKey) => ({
		siteKey,
		proxiedTop,
		names: { client: '__stomp' },
		realOrigin: () => 'https://opaque.example',
		global: { Performance: FakePerformance, performance: perf },
		getModule: () => proxyModule,
	});

	new MemoryModule(makeClient('https://a.example:')).apply();
	const aUsed1 = mem.usedJSHeapSize;
	const aTotal1 = mem.totalJSHeapSize;
	assert.ok(aUsed1 >= 700_000 && aUsed1 < 1_800_000);
	assert.ok(aTotal1 >= aUsed1);

	// 50ms cache returns identical figure even if raw heap grows immediately
	raw.used += 50_000;
	assert.equal(mem.usedJSHeapSize, aUsed1);

	// A different site gets a different baseline and its own registry entry
	const clientB = makeClient('https://b.example:');
	assert.ok(topClient.siteMemory instanceof Map);
	new MemoryModule(clientB).apply();
	assert.notEqual(clientB.siteKey, 'https://a.example:');
	assert.equal(topClient.siteMemory.size, 1);

	// Non-MemoryInfo receiver still throws TypeError (native getter check)
	const getter = Reflect.getOwnPropertyDescriptor(
		FakeMemoryInfo.prototype,
		'usedJSHeapSize',
	).get;
	assert.throws(() => getter.call({}), TypeError);
});

test('MediaSessionModule routes artwork in constructor and setter and returns cached unrouted view', async () => {
	const { MediaSessionModule } = await loadModules();
	class FakeMediaMetadata {
		constructor(init = {}) {
			this._artwork = Object.freeze(init.artwork ?? []);
		}
		get artwork() {
			return this._artwork;
		}
		set artwork(v) {
			this._artwork = Object.freeze(v);
		}
	}
	const global = { MediaMetadata: FakeMediaMetadata };
	new MediaSessionModule({ global, getModule: () => proxyModule }).apply();

	const meta = new global.MediaMetadata({
		title: 'Track',
		artwork: [{ src: 'https://cdn.example/cover.png' }],
	});
	// Underlying storage holds routed URL
	assert.equal(meta._artwork[0].src, 'routed:https://cdn.example/cover.png');
	// Getter returns unrouted view, cached to same object identity
	const view1 = meta.artwork;
	const view2 = meta.artwork;
	assert.equal(view1, view2);
	assert.equal(view1[0].src, 'https://cdn.example/cover.png');

	// Setter routes new artwork and invalidates view
	meta.artwork = [{ src: 'https://cdn.example/next.png' }];
	assert.equal(meta._artwork[0].src, 'routed:https://cdn.example/next.png');
	assert.equal(meta.artwork[0].src, 'https://cdn.example/next.png');
});
