import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules(fakeGlobals) {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as EntryTimingModule } from './src/inject/dom/modules/EntryTiming.ts';
				export { default as CalledModule } from './src/inject/dom/modules/Called.ts';
				export { calledLog } from './src/inject/dom/deferred';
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
				name: 'entry-timing-stubs',
				setup(build) {
					const stubs = [
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/deferred$/, 'deferred'],
						[/longEntryNatives$/, 'longEntryNatives'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `
								export function unrouteURL(_client, url) {
									if (url.startsWith('https://proxy.example/r/')) return url.slice('https://proxy.example/r/'.length);
									if (url.includes('/inject.js')) return null;
									return url;
								}
							`,
							deferred: `
								export const calledLog = [];
								export function deferred(name) {
									if (name === 'calledHooks') return (c) => calledLog.push(c);
									if (name === 'longFrames') return () => (e) => e._allow !== false;
									if (name === 'longTasks') return () => (e) => e._allow !== false;
									throw new Error('unexpected deferred: ' + name);
								}
							`,
							longEntryNatives: `export const unused = 0;`,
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
		return await import(
			`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
		);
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

test('CalledModule invokes deferred calledHooks with client', async () => {
	const { CalledModule, calledLog } = await loadModules({});
	const client = { id: 'called-client' };
	new CalledModule(client).apply();
	assert.deepEqual(calledLog, [client]);
});

test('EntryTimingModule unroutes LCP/element url & toJSON and delegates long-frame/task types lazily', async () => {
	class FakePerformanceEntry {
		constructor(type, url = '') {
			this._entryType = type;
			this._url = url;
		}
		get entryType() {
			return this._entryType;
		}
		get url() {
			return this._url;
		}
		toJSON() {
			return { entryType: this._entryType, url: this._url };
		}
	}
	class FakeLCP extends FakePerformanceEntry {
		get url() {
			return this._url;
		}
		toJSON() {
			return { entryType: this._entryType, url: this._url };
		}
	}
	class FakeLoAF extends FakePerformanceEntry {}
	class FakeLongTask extends FakePerformanceEntry {}

	const { EntryTimingModule } = await loadModules({
		PerformanceEntry: FakePerformanceEntry,
	});
	const client = {
		global: { Performance: function () {} },
		getModule: () => proxyModule,
	};
	const mod = new EntryTimingModule(client);
	mod.apply();

	// LCP entry hooks url getter and toJSON lazily on first entry
	const lcp = new FakeLCP(
		'largest-contentful-paint',
		'https://proxy.example/r/https://cdn.example/hero.png',
	);
	assert.equal(client.admitEntry(lcp), true);
	assert.equal(lcp.url, 'https://cdn.example/hero.png');
	assert.deepEqual(lcp.toJSON(), {
		entryType: 'largest-contentful-paint',
		url: 'https://cdn.example/hero.png',
	});

	// pageURL returns '' for proxy asset URLs and preserves empty string
	assert.equal(mod.pageURL('https://proxy.example/inject.js'), '');
	assert.equal(mod.pageURL(''), '');

	// Unknown entry type admitted by default; non-entry admitted without throwing
	assert.equal(client.admitEntry(new FakePerformanceEntry('mark')), true);
	assert.equal(client.admitEntry({}), true);

	// long-animation-frame and longtask delegate lazily to deferred handlers
	const loaf = new FakeLoAF('long-animation-frame');
	loaf._allow = false;
	assert.equal(client.admitEntry(loaf), false);
	const task = new FakeLongTask('longtask');
	task._allow = true;
	assert.equal(client.admitEntry(task), true);
});
