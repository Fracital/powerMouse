import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigateModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as NavigateModule } from './src/inject/dom/modules/Navigate.ts';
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
				name: 'navigate-stubs',
				setup(build) {
					const stubs = [
						[/config$/, 'config'],
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/activation$/, 'activation'],
						[/autofocus$/, 'autofocus'],
						[/Client$/, 'Client'],
						[/pool$/, 'pool'],
						[/siteWindows$/, 'siteWindows'],
						[/History$/, 'History'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							config: `export const SITE_RUNS = '__runs';`,
							messages: `
								export const ACTIVATED = 'activated';
								export const CLIENT_ID = 'clientId';
								export const FRAME_ENTRY = 'frameEntry';
								export const FRAME_MOVED = 'frameMoved';
								export const HISTORY_RUN = 'historyRun';
								export const NAVIGATE = 'navigate';
								export const NAVIGATION_TYPE = 'navigationType';
								export const TAB_LOAD = 'tabLoad';
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							activation: `
								export function activationState() { return 3; }
								export function markActivation() {}
								export function noteInput() {}
							`,
							autofocus: `export function autofocusFlush() { return null; }`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							pool: `export const Pool = { HistoryAcross: 0 };`,
							siteWindows: `export function siteWindows() { return {}; }`,
							History: `export default class HistoryModule {}`,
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
	return mod.NavigateModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeHarness({ nested = false, servedClient = 'sw-1' } = {}) {
	const posted = [];
	const timers = [];
	const listeners = [];
	let observerCb = null;

	class FakeDocument {
		constructor() {
			this.title = 'Home';
			this._links = [
				{
					getAttribute(k) {
						return k === 'rel' ? 'apple-touch-icon' : '/touch.png';
					},
				},
				{
					getAttribute(k) {
						return k === 'rel' ? 'shortcut icon' : '/favicon.ico';
					},
				},
			];
		}
		get readyState() {
			return 'interactive';
		}
		querySelectorAll(sel) {
			return sel === 'link[rel]' ? this._links : [];
		}
	}
	class FakeHistory {
		pushState() {
			return 'pushed';
		}
		replaceState() {
			return 'replaced';
		}
	}
	class FakeUserActivation {
		get isActive() {
			return true;
		}
		get hasBeenActive() {
			return false;
		}
	}
	class FakeEventTarget {
		addEventListener(type, fn, capture) {
			listeners.push({ type, fn, capture: !!capture });
		}
	}
	class FakeNode {}
	Object.defineProperties(FakeNode.prototype, {
		nodeType: {
			configurable: true,
			get() {
				return this._nodeType;
			},
		},
		nodeName: {
			configurable: true,
			get() {
				return this._nodeName;
			},
		},
		parentNode: {
			configurable: true,
			get() {
				return this._parentNode;
			},
		},
	});
	class FakeElement extends FakeNode {
		querySelector() {
			return null;
		}
		hasAttribute() {
			return false;
		}
	}
	class FakeNodeList {}
	Object.defineProperty(FakeNodeList.prototype, 'length', {
		configurable: true,
		get() {
			return this._items.length;
		},
	});
	class FakeMutationRecord {}
	Object.defineProperties(FakeMutationRecord.prototype, {
		type: {
			configurable: true,
			get() {
				return this._type;
			},
		},
		target: {
			configurable: true,
			get() {
				return this._target;
			},
		},
		addedNodes: {
			configurable: true,
			get() {
				return this._added;
			},
		},
		removedNodes: {
			configurable: true,
			get() {
				return this._removed;
			},
		},
	});
	class FakeMutationObserver {
		constructor(cb) {
			observerCb = cb;
		}
		observe() {}
	}
	class FakeNavigationActivation {
		get navigationType() {
			return 'push';
		}
	}
	class FakeNavigation extends FakeEventTarget {
		get activation() {
			return new FakeNavigationActivation();
		}
	}
	class FakeCurrentEntryChangeEvent {
		get navigationType() {
			return 'replace';
		}
	}

	const doc = new FakeDocument();
	const history = new FakeHistory();
	const nav = new FakeNavigation();
	const g = {
		document: doc,
		Document: FakeDocument,
		History: FakeHistory,
		history,
		UserActivation: FakeUserActivation,
		EventTarget: FakeEventTarget,
		Node: FakeNode,
		Element: FakeElement,
		NodeList: FakeNodeList,
		MutationRecord: FakeMutationRecord,
		MutationObserver: FakeMutationObserver,
		NavigationActivation: FakeNavigationActivation,
		NavigationCurrentEntryChangeEvent: FakeCurrentEntryChangeEvent,
		navigation: nav,
		navigator: { userActivation: new FakeUserActivation() },
		location: {
			protocol: 'https:',
			origin: 'https://proxy.example',
			href: 'https://proxy.example/stomp/html/a',
		},
		setTimeout(fn) {
			timers.push(fn);
			return timers.length;
		},
		addEventListener(type, fn, capture) {
			listeners.push({ type, fn, capture: !!capture });
		},
	};
	const historyMod = {
		canStep: (d) => d === -1,
		ownRun: () => null,
	};
	const client = {
		global: g,
		nested,
		servedClient,
		sandboxedOpaque: false,
		proxiedTop: g,
		origin: 'https://a.example',
		directory: '/stomp/',
		baseHref: 'https://a.example/page',
		url: { toString: () => 'https://a.example/page' },
		onionLocation: null,
		called: null,
		sites: null,
		names: { client: '__client' },
		pool: {},
		referrerOf: () => undefined,
		encodingParse: (href, base) => new URL(href, base),
		nativeFrameElement: () => null,
		postToHost: (msg) => posted.push(msg),
		onServiceWorkerMessage() {},
		ownRecords: (fn) => fn,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'HistoryModule') return historyMod;
			return null;
		},
	};
	return {
		g,
		doc,
		history,
		client,
		posted,
		timers,
		listeners,
		FakeMutationRecord,
		FakeNode,
		FakeNodeList,
		getObserverCb: () => observerCb,
	};
}

test('NavigateModule posts NAVIGATE/TAB_LOAD on pushState and filters unrelated text mutations', async () => {
	const NavigateModule = await loadNavigateModule();
	const h = makeHarness({ nested: false, servedClient: 'sw-42' });
	new NavigateModule(h.client).apply();

	// pushState schedules one deferred report with resolved shortcut icon and client id
	assert.equal(h.history.pushState(), 'pushed');
	assert.equal(h.timers.length, 1);
	h.timers.shift()();
	assert.equal(h.posted.length, 1);
	assert.deepEqual(h.posted[0].navigate, {
		url: 'https://a.example/page',
		title: 'Home',
		canGoBack: true,
		canGoForward: false,
		icon: 'https://a.example/favicon.ico',
		client: 'sw-42',
	});
	assert.deepEqual(h.posted[0].tabLoad, {
		ready: 'interactive',
		how: 'push',
		client: 'sw-42',
	});

	// characterData mutation inside a DIV is ignored (no timer scheduled)
	const div = new h.FakeNode();
	div._nodeType = 1;
	div._nodeName = 'DIV';
	const text = new h.FakeNode();
	text._nodeType = 3;
	text._nodeName = '#text';
	text._parentNode = div;
	const rec = new h.FakeMutationRecord();
	rec._type = 'characterData';
	rec._target = text;
	h.getObserverCb()([rec]);
	assert.equal(h.timers.length, 0);

	// characterData mutation inside TITLE schedules a report
	const title = new h.FakeNode();
	title._nodeType = 1;
	title._nodeName = 'TITLE';
	text._parentNode = title;
	h.doc.title = 'Updated';
	h.getObserverCb()([rec]);
	assert.equal(h.timers.length, 1);
	h.timers.shift()();
	assert.equal(h.posted[1].navigate.title, 'Updated');

	// trusted keydown posts ACTIVATED once and ignores Escape
	const keydown = h.listeners.find((l) => l.type === 'keydown' && l.capture);
	assert.ok(keydown);
	keydown.fn({ type: 'keydown', isTrusted: true, key: 'Escape' });
	assert.equal(h.posted.length, 2);
	keydown.fn({ type: 'keydown', isTrusted: true, key: 'Enter' });
	assert.equal(h.posted.length, 3);
	assert.equal(typeof h.posted[2].activated, 'string');
});

test('NavigateModule nested mode posts FRAME_MOVED without creating a MutationObserver', async () => {
	const NavigateModule = await loadNavigateModule();
	const h = makeHarness({ nested: true, servedClient: 'sw-child' });
	new NavigateModule(h.client).apply();

	// nested document skips MutationObserver
	assert.equal(h.getObserverCb(), null);
	// learned client id resolves in microtask
	await Promise.resolve();
	assert.equal(h.posted[0].clientId, 'sw-child');

	// history pushState posts FRAME_MOVED
	h.history.pushState();
	assert.equal(h.timers.length, 1);
	h.timers.shift()();
	assert.deepEqual(h.posted[1], { frameMoved: 'sw-child' });
});
