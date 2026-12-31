import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigationTimingModule(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as NavigationTimingModule } from './src/inject/dom/modules/NavigationTiming.ts';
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
				name: 'nav-timing-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/ResourceTiming$/, 'ResourceTiming'],
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/EntryTiming$/, 'EntryTiming'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `export const HOPS_MARKER = 's-hops';`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ResourceTiming: `export function hasProxyMetric() { return false; }`,
							Unroute: `export function unrouteURL(_c, u) { return u; }`,
							ownCollections: `export class LazyWeakSet extends WeakSet {}`,
							EntryTiming: `export default class EntryTimingModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const saved = new Map();
	for (const [k, v] of Object.entries(fakeGlobals)) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, {
			value: v,
			configurable: true,
			writable: true,
		});
	}
	try {
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
		return mod.NavigationTimingModule;
	} finally {
		for (const [k, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeTiming() {
	return {
		hookGetter(proto, name, wrap) {
			const desc = Reflect.getOwnPropertyDescriptor(proto, name);
			Reflect.defineProperty(proto, name, {
				...desc,
				get() {
					return wrap(this, () => desc.get.call(this));
				},
			});
		},
		hookJSON(proto, wrap) {
			const orig = proto.toJSON;
			proto.toJSON = function () {
				const json = orig.call(this);
				wrap(json, this);
				return json;
			};
			return orig;
		},
	};
}

test('NavigationTimingModule zeros foreign unload times, syncs legacy toJSON, and spoofs confidence on top pages', async () => {
	class FakeServerTiming {
		constructor(name, duration) {
			this._name = name;
			this._duration = duration;
		}
		get name() {
			return this._name;
		}
		get duration() {
			return this._duration;
		}
	}
	class FakeResourceTiming {
		get serverTiming() {
			return this._metrics;
		}
	}
	class FakeConfidence {
		get randomizedTriggerRate() {
			return 0;
		}
		get value() {
			return 'none';
		}
		toJSON() {
			return { randomizedTriggerRate: 0, value: 'none' };
		}
	}
	class FakeNavTiming extends FakeResourceTiming {
		constructor() {
			super();
			this._metrics = [new FakeServerTiming('s-hops', 99)];
		}
		get unloadEventStart() {
			return 123;
		}
		get unloadEventEnd() {
			return 456;
		}
		get confidence() {
			return null;
		}
		toJSON() {
			return {
				unloadEventStart: 123,
				unloadEventEnd: 456,
				confidence: null,
			};
		}
	}
	class FakePerfTiming {
		get unloadEventStart() {
			return 123;
		}
		get unloadEventEnd() {
			return 456;
		}
		get redirectStart() {
			return 10;
		}
		get redirectEnd() {
			return 20;
		}
		toJSON() {
			return {
				unloadEventStart: 123,
				unloadEventEnd: 456,
				redirectStart: 10,
				redirectEnd: 20,
			};
		}
	}
	class FakePerfNav {
		get redirectCount() {
			return 1;
		}
		toJSON() {
			return { redirectCount: 9 };
		}
	}
	const entry = new FakeNavTiming();
	class FakePerformance {
		getEntriesByType(t) {
			return t === 'navigation' ? [entry] : [];
		}
	}
	const perf = new FakePerformance();
	const NavigationTimingModule = await loadNavigationTimingModule({
		Performance: FakePerformance,
		PerformanceResourceTiming: FakeResourceTiming,
		PerformanceServerTiming: FakeServerTiming,
	});
	const timing = makeTiming();
	const global = {
		Object,
		performance: perf,
		PerformanceNavigationTiming: FakeNavTiming,
		PerformanceTiming: FakePerfTiming,
		PerformanceNavigation: FakePerfNav,
		PerformanceTimingConfidence: FakeConfidence,
	};
	const client = {
		global,
		nested: false,
		origin: 'https://a.example',
		getModule: (cls) => (cls.name === 'ProxyModule' ? proxyModule : timing),
	};

	new NavigationTimingModule(client).apply();

	// Foreign cross-origin redirect (hops === 99) zeros unload times
	assert.equal(entry.unloadEventStart, 0);
	assert.equal(entry.unloadEventEnd, 0);
	const json = entry.toJSON();
	assert.equal(json.unloadEventStart, 0);
	assert.equal(json.unloadEventEnd, 0);

	// Legacy PerformanceTiming & PerformanceNavigation toJSON stay in sync
	const legacy = new FakePerfTiming();
	assert.equal(legacy.unloadEventStart, 0);
	assert.equal(legacy.toJSON().unloadEventEnd, 0);
	assert.equal(new FakePerfNav().toJSON().redirectCount, 1);

	// Confidence returns a new stand-in each read with TRIGGER_RATE
	const c1 = entry.confidence;
	const c2 = entry.confidence;
	assert.notEqual(c1, c2);
	assert.equal(c1.randomizedTriggerRate, 0.4994798);
	assert.ok(c1.value === 'high' || c1.value === 'low');
	assert.equal(c1.toJSON().randomizedTriggerRate, 0.4994798);
	assert.equal(c1.toJSON().value, c1.value);
	assert.equal(json.confidence.randomizedTriggerRate, 0.4994798);
});
