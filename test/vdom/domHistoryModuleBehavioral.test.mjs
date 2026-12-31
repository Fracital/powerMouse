import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHistoryModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as HistoryModule } from './src/inject/dom/modules/History.ts';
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
				name: 'history-stubs',
				setup(build) {
					const stubs = [
						[/rewriteHTML$/, 'rewriteHTML'],
						[/StompURL$/, 'StompURL'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/freshContext$/, 'freshContext'],
						[/pool$/, 'pool'],
						[/DOMHooks$/, 'DOMHooks'],
						[/Fragment$/, 'Fragment'],
						[/NavigationHint$/, 'NavigationHint'],
						[/Visited$/, 'Visited'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							rewriteHTML: `export function routeHTML(u) { return 'routed:' + u.href; }`,
							StompURL: `
								export default class StompURL {
									constructor(u) { this.href = u.href || String(u); }
									static from(u) { return new StompURL(u); }
								}
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function unrouteURL(_c, u) { return u; }`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `
								export class LazyWeakMap extends WeakMap {}
								export class OwnWeakMap extends WeakMap {}
							`,
							Client: `export default class DocumentClient {}`,
							deferred: `export function deferred() { throw new Error('unused'); }`,
							freshContext: `export function destinationURL(d) { return d.url; }`,
							pool: `export const Pool = { HistoryAcross: 0 };`,
							DOMHooks: `export const nativeEventTarget = { addEventListener() {} };`,
							Fragment: `export default class FragmentModule {}`,
							NavigationHint: `export default class NavigationHintModule {}`,
							Visited: `export default class VisitedModule {}`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.HistoryModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

test('HistoryModule routes pushState/replaceState, blocks cross-origin URLs, steps queued back/forward, and aliases entries', async () => {
	const HistoryModule = await loadHistoryModule();

	const stateCalls = [];
	const traversals = [];
	const replaces = [];
	class FakeEntry {
		constructor(index, key, url, sameDocument = true) {
			this._index = index;
			this._key = key;
			this._url = url;
			this._sameDocument = sameDocument;
		}
		get index() {
			return this._index;
		}
		get key() {
			return this._key;
		}
		get url() {
			return this._url;
		}
		get sameDocument() {
			return this._sameDocument;
		}
	}
	const entryList = [
		new FakeEntry(0, 'k0', 'https://a.example/0'),
		new FakeEntry(1, 'k1', 'https://a.example/1'),
		new FakeEntry(2, 'k2', 'https://a.example/2'),
	];
	const curIdx = 2;
	class FakeNavigation {
		get currentEntry() {
			return entryList[curIdx];
		}
		get canGoBack() {
			return curIdx > 0;
		}
		get canGoForward() {
			return curIdx < entryList.length - 1;
		}
		entries() {
			return entryList;
		}
		back() {
			return { committed: Promise.resolve(), finished: Promise.resolve() };
		}
		forward() {
			return { committed: Promise.resolve(), finished: Promise.resolve() };
		}
		traverseTo(key) {
			traversals.push(key);
			return {
				committed: Promise.resolve(),
				finished: new Promise(() => {}),
			};
		}
	}
	class FakeHistory {
		get length() {
			return 99;
		}
		pushState(s, t, u) {
			stateCalls.push(['pushState', s, t, u]);
		}
		replaceState(s, t, u) {
			stateCalls.push(['replaceState', s, t, u]);
		}
		back() {
			stateCalls.push(['native-back']);
		}
		forward() {
			stateCalls.push(['native-forward']);
		}
		go(n) {
			stateCalls.push(['native-go', n]);
		}
	}
	const history = new FakeHistory();
	const navigation = new FakeNavigation();
	const global = {
		DOMException: FakeDOMException,
		History: FakeHistory,
		history,
		NavigationHistoryEntry: FakeEntry,
		navigation,
		location: {
			pathname: '/stomp/r/https://a.example/2',
			replace: (u) => replaces.push(u),
		},
	};
	const client = {
		global,
		url: { url: new URL('https://a.example/2') },
		baseHref: 'https://a.example/2',
		locationHref: 'https://a.example/2',
		directory: '/stomp/',
		config: {},
		nestedRoute: false,
		nested: false,
		sites: null,
		pool: [2],
		getModule: (cls) => (cls.name === 'ProxyModule' ? proxyModule : undefined),
	};

	const mod = new HistoryModule(client);
	mod.apply();

	// pushState routes same-origin URL, leaves empty URL untouched, throws on cross-origin
	history.pushState({ a: 1 }, '', '/next');
	assert.deepEqual(stateCalls.at(-1), [
		'pushState',
		{ a: 1 },
		'',
		'routed:https://a.example/next',
	]);
	history.replaceState({ a: 2 }, '', '');
	assert.deepEqual(stateCalls.at(-1), ['replaceState', { a: 2 }, '', '']);
	assert.throws(
		() => history.pushState({}, '', 'https://evil.example/x'),
		(e) => e instanceof FakeDOMException && e.name === 'SecurityError',
	);

	// length sums frame entries + Pool.HistoryAcross (3 + 2 = 5)
	assert.equal(history.length, 5);
	assert.equal(mod.canStep(-1), true);
	assert.equal(mod.canStep(1), false);

	// Double back() in one turn queues sequentially: k1 then k0; third is clamped
	history.back();
	history.back();
	history.back();
	assert.deepEqual(traversals, ['k1', 'k0']);

	// alias() keeps the original page entry identity while reading replacement's URL
	const replacement = new FakeEntry(
		2,
		'k2-sealed',
		'https://a.example/2#sealed',
	);
	mod.alias(entryList[2], replacement);
	entryList[2] = replacement;
	assert.equal(navigation.currentEntry.key, 'k2-sealed');
	assert.equal(navigation.currentEntry.url, 'https://a.example/2#sealed');
});
