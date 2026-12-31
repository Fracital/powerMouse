import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as FunctionModule } from './src/inject/modules/Function.ts';
				export { default as ResourceBufferModule } from './src/inject/modules/ResourceBuffer.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				class FakePerformance {
					setResourceTimingBufferSize(n) { globalThis.__bufSizes.push(n); }
					clearResourceTimings() { globalThis.__cleared++; }
					getEntriesByType() { return globalThis.__entries; }
				}
				class FakePO {
					constructor(cb) { globalThis.__poCb = cb; }
					observe() {}
					takeRecords() { return globalThis.__takeRecords.splice(0); }
				}
				class FakePOEL {
					getEntries() { return []; }
				}
				class FakePRT {
					get responseEnd() { return this._end ?? 0; }
				}
				globalThis.__bufSizes = [];
				globalThis.__cleared = 0;
				globalThis.__entries = [];
				globalThis.__takeRecords = [];
				globalThis.__perfListeners = [];
				globalThis.Performance = FakePerformance;
				globalThis.PerformanceObserver = FakePO;
				globalThis.PerformanceObserverEntryList = FakePOEL;
				globalThis.PerformanceResourceTiming = FakePRT;
				globalThis.EventTarget = class EventTarget {
					addEventListener(type, fn) { globalThis.__perfListeners.push({ type, fn }); }
				};
				globalThis.Event = class Event {
					constructor(type) { this.type = type; this.stopped = false; this.isTrusted = true; }
					get eventPhase() { return 0; }
					stopImmediatePropagation() { this.stopped = true; }
				};
			`,
		},
		plugins: [
			{
				name: 'fn-resbuf-stubs',
				setup(build) {
					const stubs = [
						[/functionSource$/, 'functionSource'],
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/rewriter$/, 'rewriter'],
						[/trusted$/, 'trusted'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							functionSource: `export function keepFunction() {}`,
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							rewriter: `export function modifyJS(code) { return code.replace('MAGIC', '42'); }`,
							trusted: `
								export function trustedFunction() { return null; }
								export function trustedScript(s) { return s; }
							`,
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
	functionStrings: new WeakMap(),
	wrapFunction(native, wrap, construct) {
		if (!construct) {
			return function (...args) {
				return wrap(native, this, args);
			};
		}
		function Wrapped(...args) {
			return wrap(native, this, args, new.target);
		}
		Wrapped.prototype = native.prototype;
		return Wrapped;
	},
};

test('FunctionModule rewrites function bodies, preserves original source, enforces CSP/TrustedTypes, and handles subclassing', async () => {
	const { FunctionModule } = await loadModules();
	let trustedBlock = false;
	let evalRefusal = null;
	const g = {
		Function,
		eval: (code) => (0, eval)(code),
	};
	const client = {
		global: g,
		config: {},
		scriptFacts: { evaluates: true },
		trustedValue: (v) => (trustedBlock ? null : v),
		codeEval: () => evalRefusal,
		codeBaseURL: () => new URL('https://a.example/page'),
		noteCodeSample() {},
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new FunctionModule(client).apply();

	// Body is rewritten (MAGIC -> 42) while functionStrings keeps original source
	const fn = new g.Function('a', 'return a + MAGIC;');
	assert.equal(fn(8), 50);
	assert.equal(
		proxyModule.functionStrings.get(fn),
		'function anonymous(a\n) {\nreturn a + MAGIC;\n}',
	);

	// Zero-arg call passes through
	const empty = new g.Function();
	assert.equal(typeof empty, 'function');

	// Trusted Types refusal returns undefined when called without new
	trustedBlock = true;
	assert.equal(g.Function('return 1'), undefined);
	trustedBlock = false;

	// CSP refusal throws configured error
	evalRefusal = { error: new EvalError('blocked') };
	assert.throws(() => new g.Function('return 1'), EvalError);
	evalRefusal = null;

	// Subclass preserves custom prototype
	class SubFn extends g.Function {}
	const sub = new SubFn('return 9;');
	assert.equal(sub(), 9);
	assert.equal(Object.getPrototypeOf(sub), SubFn.prototype);
});

test('ResourceBufferModule sizes native buffer for proxy entries and clears adoptedLoads', async () => {
	const { ResourceBufferModule } = await loadModules();
	globalThis.__bufSizes = [];
	globalThis.__cleared = 0;
	globalThis.__entries = [
		{ name: 'proxy-1', page: false },
		{ name: 'proxy-2', page: false },
		{ name: 'page-1', page: true },
	];
	const perf = new globalThis.Performance();
	const client = {
		global: {
			performance: perf,
			Performance: globalThis.Performance,
			PerformanceObserver: globalThis.PerformanceObserver,
		},
		adoptedLoads: [{ name: 'old' }],
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};
	const mod = new ResourceBufferModule(client);
	mod.start((entry) => !!entry.page);

	// Initial native size = held (3) + room (250 - 1 = 249) = 252
	assert.equal(globalThis.__bufSizes[0], 252);

	// setResourceTimingBufferSize(10) -> held (3) + (10 - 1) = 12
	perf.setResourceTimingBufferSize(10);
	assert.equal(globalThis.__bufSizes.at(-1), 12);

	// Spurious trusted bufferfull while room > 0 is stopped
	const fullListener = globalThis.__perfListeners.find(
		(l) => l.type === 'resourcetimingbufferfull',
	);
	assert.ok(fullListener);
	const ev = new globalThis.Event('resourcetimingbufferfull');
	fullListener.fn(ev);
	assert.equal(ev.stopped, true);

	// clearResourceTimings resets adoptedLoads and restores native size to 10
	perf.clearResourceTimings();
	assert.equal(globalThis.__cleared, 1);
	assert.equal(client.adoptedLoads.length, 0);
	assert.equal(globalThis.__bufSizes.at(-1), 10);
});
