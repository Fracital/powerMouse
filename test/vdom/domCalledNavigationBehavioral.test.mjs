import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { calledNavigation } from './src/inject/dom/calledNavigation.ts';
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
				name: 'called-nav-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/\.\.\/routeURL$/, 'routeURL'],
						[/\.\.\/modules\/Proxy$/, 'Proxy'],
						[/\.\.\/modules\/Unroute$/, 'Unroute'],
						[/\.\.\/nativeErrors$/, 'nativeErrors'],
						[/\.\/Client$/, 'Client'],
						[/\.\/freshContext$/, 'freshContext'],
						[/\.\/sourcePolicy$/, 'sourcePolicy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `export function formQuery() { return ''; }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function unrouteURL(_c, url) { return url; }`,
							nativeErrors: `export function withStack(err) { return err; }`,
							Client: `export function addDocumentOpenListener() {}`,
							freshContext: `export function destinationURL(url) { return url; }`,
							sourcePolicy: `export function sourcePolicy() { return null; }`,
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

test('calledNavigation returns undefined without Navigation API and handles host heard() messages', async () => {
	const { calledNavigation } = await loadModule();

	const told = [];
	const tell = (msg) => told.push(msg);
	const session = {
		entries: [
			{
				url: 'https://example.test/',
				key: 'k1',
				id: 'i1',
				index: 0,
				sameDocument: true,
				state: null,
			},
		],
		index: 0,
		length: 1,
		state: null,
	};

	// Missing navigation / NavigateEvent returns undefined
	assert.equal(
		calledNavigation(
			{ global: {} },
			{ port: {}, session },
			'https://example.test/',
			tell,
		),
		undefined,
	);
	assert.equal(
		calledNavigation(
			{ global: { navigation: {} } },
			{ port: {}, session },
			'https://example.test/',
			tell,
		),
		undefined,
	);

	class FakeNavigateEvent extends Event {
		get info() {
			return this._info;
		}
		get destination() {
			return this._destination;
		}
	}
	class FakeNavigationDestination {
		getState() {
			return undefined;
		}
	}
	class FakeHistory {
		get scrollRestoration() {
			return 'auto';
		}
		pushState() {}
		replaceState() {}
		go() {}
		back() {}
		forward() {}
	}
	class FakeDocument extends EventTarget {
		getElementById() {
			return null;
		}
		get activeElement() {
			return null;
		}
	}
	class FakeHTMLElement extends EventTarget {
		focus() {}
		blur() {}
	}
	class FakeNavigation extends EventTarget {
		constructor() {
			super();
			this.currentEntry = null;
			this.transition = null;
			this.activation = null;
		}
		entries() {
			return [];
		}
		navigate() {}
		reload() {}
		traverseTo() {}
		back() {}
		forward() {}
		updateCurrentEntry() {}
	}

	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
	const g = Object.assign(new EventTarget(), {
		navigation: new FakeNavigation(),
		Navigation: FakeNavigation,
		FormData: class FakeFormData {},
		history: new FakeHistory(),
		NavigateEvent: FakeNavigateEvent,
		NavigationDestination: FakeNavigationDestination,
		NavigationHistoryEntry: class NavigationHistoryEntry extends EventTarget {},
		NavigationTransition: class NavigationTransition {},
		NavigationActivation: class NavigationActivation {},
		NavigationCurrentEntryChangeEvent: class extends Event {},
		History: FakeHistory,
		Document: FakeDocument,
		HTMLElement: FakeHTMLElement,
		document: new FakeDocument(),
		location: {
			href: 'https://example.test/',
			origin: 'https://example.test',
			reload() {},
		},
		DOMException,
		structuredClone,
		Promise,
		AbortController,
		EventTarget,
		Event,
		URL,
		Reflect,
		Object,
		crypto: { randomUUID: () => 'uuid-1' },
		scrollTo() {},
		setTimeout,
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() {
			return true;
		},
	});
	const client = {
		global: g,
		getModule: () => proxyModule,
		url: { url: new URL('https://example.test/') },
	};

	const nav = calledNavigation(
		client,
		{ port: { postMessage() {} }, session },
		'https://example.test/',
		tell,
	);
	assert.ok(nav);
	assert.equal(typeof nav.heard, 'function');

	// Missing req or oversized req (>64 chars) is ignored
	nav.heard({ traverse: { key: 'k1' } });
	nav.heard({ traverse: { req: 'x'.repeat(65), key: 'k1' } });
	assert.equal(told.length, 0);

	// Unknown pop target, abort, and failed:true are safe no-ops
	nav.heard({ pop: { key: 'missing' } });
	nav.heard({ abort: { req: 'r1', key: 'missing' } });
	nav.heard({ failed: true });
	assert.equal(told.length, 0);
});
