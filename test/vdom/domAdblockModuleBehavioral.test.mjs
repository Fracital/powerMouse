import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAdblockModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as AdblockModule } from './src/inject/dom/modules/Adblock.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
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
				name: 'adblock-stubs',
				setup(build) {
					const stubs = [
						[/blocker\/types$/, 'blockerTypes'],
						[/Module$/, 'Module'],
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
							blockerTypes: `export const ADBLOCK_PORT = 'adblockPort';`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							Client: `
								export default class DocumentClient {}
								export const openListeners = [];
								export function addDocumentOpenListener(_g, fn) { openListeners.push(fn); }
								export function fireOpen() { for (const fn of openListeners.splice(0)) fn(); }
							`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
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
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('AdblockModule hides its adoptedStyleSheet, queries generic selectors, switches mode, and runs scriptlet once', async () => {
	const { AdblockModule } = await loadAdblockModule();
	let realAdopted = [];
	const insertedRules = [];
	const replacedCss = [];
	let observerCb = null;
	let observerDisconnected = 0;
	let observerObserved = 0;
	const posted = [];
	let channelPort2 = null;
	const timers = [];

	class FakeCSSRuleList {
		constructor(...items) {
			this._items = items;
		}
		push(item) {
			this._items.push(item);
		}
		get length() {
			return this._items.length;
		}
	}
	class FakeCSSStyleSheet {
		constructor() {
			this._rules = new FakeCSSRuleList();
		}
		get cssRules() {
			return this._rules;
		}
		replaceSync(text) {
			replacedCss.push(text);
			this._rules = new FakeCSSRuleList();
			if (text) {
				for (const line of text.split('\n')) {
					if (line) this._rules.push({ cssText: line });
				}
			}
		}
		insertRule(rule) {
			insertedRules.push(rule);
			this._rules.push({ cssText: rule });
			return this._rules.length - 1;
		}
	}
	class FakeCSSStyleDeclaration {
		getPropertyValue() {
			return '';
		}
		setProperty() {}
	}
	class FakeDocument {
		querySelectorAll() {
			return [];
		}
		evaluate() {
			return {};
		}
		createElement() {
			return {};
		}
	}
	Object.defineProperty(FakeDocument.prototype, 'adoptedStyleSheets', {
		configurable: true,
		enumerable: true,
		get() {
			return realAdopted;
		},
		set(v) {
			realAdopted = Array.from(v);
		},
	});
	class FakeNode {
		appendChild() {}
		contains() {
			return false;
		}
	}
	Object.defineProperties(FakeNode.prototype, {
		parentElement: { configurable: true, get: () => null },
		textContent: { configurable: true, get: () => '' },
		nodeType: {
			configurable: true,
			get() {
				return this._nodeType ?? 1;
			},
		},
		isConnected: { configurable: true, get: () => true },
	});
	class FakeElement extends FakeNode {
		constructor(attrs = {}) {
			super();
			this._attrs = attrs;
		}
		querySelectorAll() {
			return [];
		}
		querySelector() {
			return null;
		}
		closest() {
			return null;
		}
		getAttribute(k) {
			return this._attrs[k] ?? null;
		}
		getAttributeNames() {
			return Object.keys(this._attrs);
		}
		removeAttribute() {}
		setAttribute() {}
		remove() {}
		attachShadow() {
			return {};
		}
		insertAdjacentElement() {}
		getBoundingClientRect() {
			return {};
		}
	}
	Object.defineProperty(FakeElement.prototype, 'tagName', {
		configurable: true,
		get: () => 'DIV',
	});
	class FakeHTMLElement extends FakeElement {}
	Object.defineProperty(FakeHTMLElement.prototype, 'style', {
		configurable: true,
		get: () => new FakeCSSStyleDeclaration(),
	});
	class FakeHTMLIFrameElement extends FakeHTMLElement {}
	Object.defineProperty(FakeHTMLIFrameElement.prototype, 'src', {
		configurable: true,
		set() {},
	});
	class FakeNodeList {
		constructor(...items) {
			this._items = items;
			for (let i = 0; i < items.length; i++) this[i] = items[i];
		}
		get length() {
			return this._items.length;
		}
	}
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
	});
	class FakeMutationObserver {
		constructor(cb) {
			observerCb = cb;
		}
		observe() {
			observerObserved++;
		}
		disconnect() {
			observerDisconnected++;
		}
	}
	class FakeXPathResult {}
	Object.defineProperty(FakeXPathResult.prototype, 'snapshotLength', {
		configurable: true,
		get: () => 0,
	});
	FakeXPathResult.prototype.snapshotItem = () => null;
	class FakeEventTarget {
		addEventListener() {}
	}
	class FakeMessageChannel {
		constructor() {
			this.port1 = { onmessage: null, postMessage() {}, close() {} };
			this.port2 = {
				postMessage: (data) => this.port1.onmessage?.({ data }),
				close() {},
			};
			channelPort2 = this.port2;
		}
	}

	const doc = new FakeDocument();
	// Use globalThis as client.global so `foreign = global !== globalThis` is false
	const origProps = {};
	const setTemp = (k, v) => {
		origProps[k] = Object.getOwnPropertyDescriptor(globalThis, k);
		Object.defineProperty(globalThis, k, {
			configurable: true,
			writable: true,
			value: v,
		});
	};
	const fetchCalls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		fetchCalls.push({ url, body: JSON.parse(init.body) });
		return { json: async () => ['.ad-banner'] };
	};
	setTemp('CSSStyleSheet', FakeCSSStyleSheet);
	setTemp('CSSRuleList', FakeCSSRuleList);
	setTemp('CSSStyleDeclaration', FakeCSSStyleDeclaration);
	setTemp('Document', FakeDocument);
	setTemp('document', doc);
	setTemp('Node', FakeNode);
	setTemp('Element', FakeElement);
	setTemp('HTMLElement', FakeHTMLElement);
	setTemp('HTMLIFrameElement', FakeHTMLIFrameElement);
	setTemp('NodeList', FakeNodeList);
	setTemp('MutationRecord', FakeMutationRecord);
	setTemp('MutationObserver', FakeMutationObserver);
	setTemp('XPathResult', FakeXPathResult);
	setTemp('EventTarget', FakeEventTarget);
	setTemp('MessageChannel', FakeMessageChannel);
	setTemp('getComputedStyle', () => new FakeCSSStyleDeclaration());
	setTemp('setTimeout', (fn) => {
		timers.push(fn);
		return timers.length;
	});
	setTemp('clearTimeout', () => {});
	setTemp('location', { protocol: 'https:', origin: 'https://proxy.example' });
	setTemp('addEventListener', () => {});

	try {
		const client = {
			global: globalThis,
			blocking: true,
			nested: false,
			directory: '/stomp/',
			url: {
				url: new URL('https://a.example/page'),
				toString: () => 'https://a.example/page',
			},
			ownCallback: (fn) => fn,
			postToHost: (msg) => posted.push(msg),
			compile: (_args, src) => () => {
				globalThis.__scriptletRan = src;
			},
			getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
		};

		new AdblockModule(client).apply();
		client.adblock({
			hide: ['.initial-ad'],
			procedural: [],
			exceptions: [],
			generichide: false,
			mode: 'hide',
			script: 'run-once',
		});

		// Blocker sheet is adopted on the real list, hidden from document.adoptedStyleSheets
		assert.equal(realAdopted.length, 1);
		assert.equal(doc.adoptedStyleSheets.length, 0);
		assert.equal(replacedCss[0], '.initial-ad{display:none!important}');
		assert.equal(posted.length, 1);
		assert.equal(observerObserved, 1);

		// Assigning page sheets preserves them in the view and keeps blocker sheet at the end
		const userSheet = new FakeCSSStyleSheet();
		doc.adoptedStyleSheets = [userSheet];
		assert.equal(doc.adoptedStyleSheets.length, 1);
		assert.equal(doc.adoptedStyleSheets[0], userSheet);
		assert.equal(realAdopted.length, 2);
		assert.equal(realAdopted[0], userSheet);

		// Mutation record queues element class/id and asks /stomp/adblock
		const el = new FakeElement({ id: 'hero-ad', class: 'ad-banner foo' });
		const rec = new FakeMutationRecord();
		rec._type = 'attributes';
		rec._target = el;
		rec._added = new FakeNodeList();
		observerCb([rec]);
		assert.equal(timers.length, 1);
		timers.shift()();
		await new Promise((r) => setImmediate(r));
		assert.equal(fetchCalls.length, 1);
		assert.equal(fetchCalls[0].url, 'https://proxy.example/stomp/adblock');
		assert.deepEqual(fetchCalls[0].body.ids, ['hero-ad']);
		assert.deepEqual(fetchCalls[0].body.classes, ['ad-banner', 'foo']);
		assert.deepEqual(insertedRules, ['.ad-banner{display:none!important}']);

		// Live mode toggle disables sheet and disconnects observer
		channelPort2.postMessage({ type: 'mode', enabled: false });
		assert.equal(replacedCss.at(-1), '');
		assert.equal(observerDisconnected, 1);
	} finally {
		globalThis.fetch = origFetch;
		for (const [k, desc] of Object.entries(origProps)) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
});
