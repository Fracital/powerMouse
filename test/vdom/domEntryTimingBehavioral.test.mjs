import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEntryTiming() {
	globalThis.PerformanceEntry = class PerformanceEntry {
		get entryType() {
			return this._entryType ?? '';
		}
	};
	const built = await esbuild.build({
		stdin: {
			contents: `export { default as EntryTimingModule } from './src/inject/dom/modules/EntryTiming.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-entry-deps',
				setup(build) {
					const stubs = new Map([
						[
							'../../Module',
							`export default class Module { constructor(client) { this.client = client; } }`,
						],
						['../../modules/Proxy', `export default class ProxyModule {}`],
						[
							'../../modules/Unroute',
							`export const unrouteURL = (_c, u) => u.includes('/routed/') ? u.replace('/routed/', '/orig/') : null;`,
						],
						['../Client', `export default class DocumentClient {}`],
						['../deferred', `export const deferred = () => () => () => true;`],
						['../longEntryNatives', `export const __noop = 0;`],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('EntryTimingModule registers admitEntry, lazily hooks first entry prototype, and unroutes LCP/element url and toJSON', async () => {
	const { EntryTimingModule } = await loadEntryTiming();

	class FakeLCP extends globalThis.PerformanceEntry {
		constructor(url) {
			super();
			this._entryType = 'largest-contentful-paint';
			this._url = url;
		}
		get url() {
			return this._url;
		}
		toJSON() {
			return { entryType: this._entryType, url: this._url };
		}
	}

	const client = {
		admitEntry: null,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		global: {
			Performance: function Performance() {},
		},
	};

	const mod = new EntryTimingModule(client);
	mod.apply();
	assert.equal(typeof client.admitEntry, 'function');

	// pageURL unroutes known routed URLs, strips unknown non-empty URLs, and preserves empty/non-string.
	assert.equal(
		mod.pageURL('https://proxy.test/routed/img.png'),
		'https://proxy.test/orig/img.png',
	);
	assert.equal(mod.pageURL('https://proxy.test/host/secret.png'), '');
	assert.equal(mod.pageURL(''), '');
	assert.equal(mod.pageURL(42), 42);

	// First entry installs getter and toJSON hooks lazily.
	const entry = new FakeLCP('https://proxy.test/routed/hero.webp');
	assert.equal(client.admitEntry(entry), true);
	assert.equal(entry.url, 'https://proxy.test/orig/hero.webp');
	assert.deepEqual(entry.toJSON(), {
		entryType: 'largest-contentful-paint',
		url: 'https://proxy.test/orig/hero.webp',
	});

	// Unknown entry types pass through unfiltered.
	class UnknownEntry extends globalThis.PerformanceEntry {
		constructor() {
			super();
			this._entryType = 'mark';
		}
	}
	assert.equal(client.admitEntry(new UnknownEntry()), true);

	// onType / first installs once per type.
	let installs = 0;
	class CustomEntry extends globalThis.PerformanceEntry {
		constructor() {
			super();
			this._entryType = 'custom-x';
		}
	}
	mod.onType(
		'custom-x',
		mod.first(
			() => {
				installs++;
			},
			() => false,
		),
	);
	assert.equal(client.admitEntry(new CustomEntry()), false);
	assert.equal(client.admitEntry(new CustomEntry()), false);
	assert.equal(installs, 1);
});
