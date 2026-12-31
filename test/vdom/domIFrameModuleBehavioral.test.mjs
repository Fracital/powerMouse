import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadIFrameWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as IFrameModule } from './src/inject/dom/modules/IFrame.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
				export { setSwapping } from './src/inject/dom/freshContext';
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
				name: 'iframe-stubs',
				setup(build) {
					const stubs = [
						[/config$/, 'config'],
						[/extensions\/types$/, 'extTypes'],
						[/freshFrame$/, 'freshFrame'],
						[/rewriteHTML$/, 'rewriteHTML'],
						[/StompURL$/, 'StompURL'],
						[/transport\/messages$/, 'messages'],
						[/visited$/, 'visited'],
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/\.\.\/document$/, 'document'],
						[/freshContext$/, 'freshContext'],
						[/links$/, 'links'],
						[/sandbox$/, 'sandbox'],
						[/Context$/, 'Context'],
						[/DOMHooks$/, 'DOMHooks'],
						[/MutationObserver$/, 'MutationObserver'],
						[/NavigationHint$/, 'NavigationHint'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							config: `export function parseConfig(c) { return c; }`,
							extTypes: `export const RUNTIME_GLOBAL = '__extRuntime';`,
							freshFrame: `export const FRESH_FRAME_EVENT = 'stomp-fresh-frame';`,
							rewriteHTML: `export function routeHTML(u) { return 'https://proxy.example/stomp/html/' + encodeURIComponent(u.href || u); }`,
							StompURL: `export default class StompURL { constructor(u) { this.href = u.href || String(u); } }`,
							messages: `
								export const CSP_FACTS = '__cspFacts';
								export const FRESH_RETURN_ROUTE = 'fresh/return';
							`,
							visited: `export function isLinkRoute() { return false; }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `
								export function scopePrefix() { return 'https://proxy.example/stomp/'; }
								export function unrouteURL(_c, u) {
									const s = String(u);
									const p = 'https://proxy.example/stomp/html/';
									return s.startsWith(p) ? decodeURIComponent(s.slice(p.length)) : null;
								}
							`,
							Client: `
								export default class DocumentClient {
									constructor(_cfg, global) {
										this.global = global;
										this.applied = false;
										this.shellPending = false;
									}
									noteCreator() {}
									apply() { this.applied = true; }
								}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
							document: `export function addClientModules() {}`,
							freshContext: `
								export const swappingFrames = new Set();
								export function setSwapping(el) { swappingFrames.add(el); }
								export let containerResult = null;
								export function containerOf() { return containerResult; }
								export function destinationURL(d) { return d.url; }
								export function frameDestination() { return undefined; }
								export function frameWindow(el) { return el._win ?? null; }
								export function freshFrame() { return true; }
								export function recordFresh() {}
							`,
							links: `
								export function baseTarget() { return ''; }
								export function clickedLink() { return null; }
							`,
							sandbox: `
								export function pageSandbox(el) { return el._attrs?.sandbox ?? null; }
								export function sandboxTokens(s) { return new Set(s.split(/\\s+/).filter(Boolean)); }
							`,
							Context: `
								export default class ContextModule {}
								export function initialBlank(w) { return w.location?.href === 'about:blank'; }
								export function isStomp(w, key) { return key in w; }
							`,
							DOMHooks: `
								export const nativeElement = {
									getAttribute(k) { return this._attrs?.[k] ?? null; },
								};
							`,
							MutationObserver: `
								export const hiddenMutation = () => {};
								export function markerPrefix() { return 'data-s-'; }
							`,
							NavigationHint: `export default class NavigationHintModule {}`,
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

test('IFrameModule guards contentWindow/contentDocument, sweeps blank frames, suppresses shell load, and handles FRESH_FRAME_EVENT', async () => {
	const { IFrameModule, setSwapping } = await loadIFrameWithHooks();

	const docListeners = [];
	const winListeners = [];
	class FakeEvent {
		constructor(type) {
			this.type = type;
			this.stopped = false;
			this.defaultPrevented = false;
		}
		stopImmediatePropagation() {
			this.stopped = true;
		}
		preventDefault() {
			this.defaultPrevented = true;
		}
	}
	class FakeEventTarget {
		addEventListener(type, fn, capture) {
			winListeners.push({ type, fn, capture: !!capture });
		}
	}
	class FakeHTMLIFrameElement {
		constructor(attrs = {}, win = null) {
			this._attrs = attrs;
			this._win = win;
		}
		get contentWindow() {
			return this._win;
		}
		get contentDocument() {
			return this._win?.document ?? null;
		}
	}
	class FakeHTMLFormElement {}
	FakeHTMLFormElement.prototype.submit = () => {};

	const restrictedSet = new WeakSet();
	const restrictedObj = { restricted: true };
	const ctxMod = {
		restrictedContexts: restrictedSet,
		pendingForeign: () => null,
		pending: (w) => w,
		newRestricted: (w) => w,
		restrictOpaque: () => {
			restrictedSet.add(restrictedObj);
			return restrictedObj;
		},
		hold() {},
	};

	const g = {
		length: 0,
		Event: FakeEvent,
		EventTarget: FakeEventTarget,
		HTMLIFrameElement: FakeHTMLIFrameElement,
		HTMLFormElement: FakeHTMLFormElement,
		location: { href: 'https://proxy.example/stomp/html/top' },
		document: {
			addEventListener(type, fn, capture) {
				docListeners.push({ type, fn, capture: !!capture });
			},
		},
		addEventListener(type, fn, capture) {
			winListeners.push({ type, fn, capture: !!capture });
		},
		open: () => null,
		setTimeout: (fn) => fn(),
	};
	g.parent = g;
	g.top = g;

	const client = {
		global: g,
		config: {},
		codec: { key: 'k' },
		nested: false,
		sandboxedOpaque: false,
		originKey: 'https://a.example',
		scriptFacts: {},
		names: { client: '__client' },
		opaqueFrames: new WeakSet(),
		openedWindows: new WeakSet(),
		allows: () => true,
		navigatorOf: () => null,
		frameNamed: () => null,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'ContextModule') return ctxMod;
			return null;
		},
	};

	new IFrameModule(client).apply();

	// Sandboxed opaque iframe returns restricted window and null contentDocument
	const sandboxedWin = { location: { href: 'about:blank' }, document: {} };
	const sandboxedFrame = new FakeHTMLIFrameElement(
		{ sandbox: 'allow-scripts' },
		sandboxedWin,
	);
	assert.equal(sandboxedFrame.contentWindow, restrictedObj);
	assert.equal(sandboxedFrame.contentDocument, null);
	assert.equal('__client' in sandboxedWin, false);

	// Reachable blank iframe gets injected and applied
	const blankWin = { location: { href: 'about:blank' }, document: {} };
	blankWin.parent = g;
	const blankFrame = new FakeHTMLIFrameElement({}, blankWin);
	assert.equal(blankFrame.contentWindow, blankWin);
	assert.equal(blankFrame.contentDocument, blankWin.document);
	assert.equal(blankWin.__client.applied, true);

	// sweepFrames injects blank child without src and skips child with src
	const sweepTarget = {
		location: { href: 'about:blank' },
		parent: g,
		frameElement: new FakeHTMLIFrameElement({}),
	};
	const skipTarget = {
		location: { href: 'about:blank' },
		parent: g,
		frameElement: new FakeHTMLIFrameElement({ src: 'https://x.example/' }),
	};
	g[0] = sweepTarget;
	g[1] = skipTarget;
	g.length = 2;
	client.sweepFrames();
	assert.equal(sweepTarget.__client.applied, true);
	assert.equal('__client' in skipTarget, false);

	// Shell load listener suppresses premature load for shellPending and swappingFrames
	const loadListener = docListeners.find((l) => l.type === 'load' && l.capture);
	assert.ok(loadListener);
	blankWin.__client.shellPending = true;
	const shellEv = new FakeEvent('load');
	shellEv.target = blankFrame;
	loadListener.fn(shellEv);
	assert.equal(shellEv.stopped, true);

	setSwapping(sandboxedFrame);
	const swapEv = new FakeEvent('load');
	swapEv.target = sandboxedFrame;
	loadListener.fn(swapEv);
	assert.equal(swapEv.stopped, true);

	// FRESH_FRAME_EVENT only triggers freshFrame for same-scope URLs
	const freshListener = docListeners.find(
		(l) => l.type === 'stomp-fresh-frame' && l.capture,
	);
	assert.ok(freshListener);
	const freshCalls = [];
	client.freshFrame = (el, to) => {
		freshCalls.push([el, to]);
		return true;
	};
	const badEv = new FakeEvent('stomp-fresh-frame');
	badEv.target = blankFrame;
	badEv.detail = 'https://evil.example/x';
	freshListener.fn(badEv);
	assert.equal(freshCalls.length, 0);
	assert.equal(badEv.defaultPrevented, false);

	const goodEv = new FakeEvent('stomp-fresh-frame');
	goodEv.target = blankFrame;
	goodEv.detail = 'https://proxy.example/stomp/html/next';
	freshListener.fn(goodEv);
	assert.deepEqual(freshCalls, [
		[blankFrame, 'https://proxy.example/stomp/html/next'],
	]);
	assert.equal(goodEv.defaultPrevented, true);
});
