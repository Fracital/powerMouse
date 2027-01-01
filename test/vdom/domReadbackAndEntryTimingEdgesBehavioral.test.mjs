import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEntryTiming() {
	const out = await esbuild.build({
		banner: {
			js: `
				globalThis.PerformanceEntry = class PerformanceEntry {
					constructor(entryType) { this._entryType = entryType; }
					get entryType() { return this._entryType; }
				};
			`,
		},
		stdin: {
			contents: `
				export { default as EntryTimingModule } from './src/inject/dom/modules/EntryTiming';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'stubs',
				setup(build) {
					build.onResolve({ filter: /inject\/Module$/ }, () => ({
						path: 'Module',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'Proxy',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'Unroute',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'deferred',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /longEntryNatives$/ }, () => ({
						path: 'longEntryNatives',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module:
								'export default class Module { constructor(c) { this.client = c; } }',
							Proxy: 'export default class ProxyModule {}',
							Unroute: `
								export function unrouteURL(_c, url) {
									return url.startsWith('/stomp/') ? url.slice('/stomp/'.length) : null;
								}
							`,
							deferred: `
								export function deferred(name) {
									return globalThis.__testDeferred(name);
								}
							`,
							longEntryNatives: 'export {};',
						};
						return { loader: 'js', contents: defs[args.path] };
					});
				},
			},
		],
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeProxyModule() {
	return {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};
}

test('EntryTimingModule hooks LCP/element prototypes once, unroutes pageURL, and handles deferred longtask', async () => {
	const { EntryTimingModule } = await loadEntryTiming();
	const proxyModule = makeProxyModule();
	const deferredCalls = [];
	globalThis.__testDeferred = (name) => {
		deferredCalls.push(name);
		return () => (entry) => entry._allow === true;
	};

	try {
		const client = {
			global: { Performance: function Performance() {} },
			admitEntry: null,
			getModule: () => proxyModule,
		};
		const mod = new EntryTimingModule(client);
		mod.apply();

		// pageURL unroutes proxy URLs, blanks proxy-own URLs, and preserves empty/non-strings.
		assert.equal(
			mod.pageURL('/stomp/https://cdn.test/img.png'),
			'https://cdn.test/img.png',
		);
		assert.equal(mod.pageURL('https://proxy.test/bundle.js'), '');
		assert.equal(mod.pageURL(''), '');
		assert.equal(mod.pageURL(undefined), undefined);

		// first() installs once per type.
		let installs = 0;
		const fn = mod.first(
			() => {
				installs++;
			},
			(e) => e.ok,
		);
		assert.equal(fn({ ok: true }), true);
		assert.equal(fn({ ok: false }), false);
		assert.equal(installs, 1);

		// hookGetter and hookJSON return undefined on missing members.
		assert.equal(
			mod.hookGetter({}, 'missing', () => 1),
			undefined,
		);
		assert.equal(
			mod.hookJSON({}, () => {}),
			undefined,
		);

		// LCP entry prototype gets url getter and toJSON wrapped.
		class FakeLCP extends globalThis.PerformanceEntry {
			constructor(rawUrl) {
				super('largest-contentful-paint');
				this._rawUrl = rawUrl;
			}
			get url() {
				return this._rawUrl;
			}
			toJSON() {
				return { url: this._rawUrl, name: 'lcp' };
			}
		}
		const e1 = new FakeLCP('/stomp/https://site.test/hero.webp');
		const e2 = new FakeLCP('https://proxy.test/internal.png');
		assert.equal(client.admitEntry(e1), true);
		assert.equal(client.admitEntry(e2), true);
		assert.equal(e1.url, 'https://site.test/hero.webp');
		assert.equal(e1.toJSON().url, 'https://site.test/hero.webp');
		assert.equal(e2.url, '');
		assert.equal(e2.toJSON().url, '');

		// Unhandled entry types and non-entry objects are admitted.
		const mark = new globalThis.PerformanceEntry('mark');
		assert.equal(client.admitEntry(mark), true);
		assert.equal(client.admitEntry({}), true);

		// Deferred longtask initializes once and filters entries.
		const t1 = new globalThis.PerformanceEntry('longtask');
		t1._allow = true;
		const t2 = new globalThis.PerformanceEntry('longtask');
		t2._allow = false;
		assert.equal(client.admitEntry(t1), true);
		assert.equal(client.admitEntry(t2), false);
		assert.deepEqual(deferredCalls, ['longTasks']);
	} finally {
		delete globalThis.__testDeferred;
	}
});
