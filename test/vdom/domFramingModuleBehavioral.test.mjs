import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFramingModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as FramingModule } from './src/inject/dom/modules/Framing.ts';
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
				name: 'framing-stubs',
				setup(build) {
					const stubs = [
						[/routeURL$/, 'routeURL'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/hostGeometry$/, 'hostGeometry'],
						[/siteWindows$/, 'siteWindows'],
						[/Context$/, 'Context'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `
								export const ROUTE_PROTOCOLS = ['http:', 'https:'];
								export function parseRoutedURL(raw, _codec, prefix) {
									const rest = raw.slice((prefix + 'html/').length);
									return { url: new URL(decodeURIComponent(rest)) };
								}
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function routedPrefix(c) { return 'https://proxy.example' + c.directory; }`,
							Client: `
								export default class DocumentClient {}
								export const openListeners = [];
								export function addDocumentOpenListener(_g, fn) { openListeners.push(fn); }
							`,
							deferred: `export function deferred(name) { return (g) => [{ name, w: g.innerWidth }]; }`,
							hostGeometry: `export function hostGeometry(c) { c._hostGeometryCalled = true; }`,
							siteWindows: `
								export function nativeTopOf() { return this.top; }
								export function siteWindows() {
									return {
										keepTopFocus() {},
										isHub() { return false; },
										restrictAcross(_c, _ctx, w) { return { restricted: w }; },
									};
								}
							`,
							Context: `
								export default class ContextModule {}
								export function reachableClients(a, b) { return a.origin === b.origin; }
							`,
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
	return mod.FramingModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeFakeGlobal({
	nested = false,
	realFrameEl = null,
	realOpener = null,
	realParent = null,
	realTop = null,
	realReferrer = '',
	navRelatedApps = async () => {
		throw new Error('only top-level');
	},
	viewportSegments = null,
} = {}) {
	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'referrer', {
		configurable: true,
		enumerable: true,
		get() {
			return realReferrer;
		},
	});
	class FakeNavigator {}
	FakeNavigator.prototype.getInstalledRelatedApps = navRelatedApps;
	class FakeViewport {}
	Object.defineProperty(FakeViewport.prototype, 'segments', {
		configurable: true,
		enumerable: true,
		get() {
			return viewportSegments;
		},
	});
	class FakeMessageEvent {}
	Object.defineProperty(FakeMessageEvent.prototype, 'source', {
		configurable: true,
		enumerable: true,
		get() {
			return this._source;
		},
	});
	const viewport = new FakeViewport();
	const listeners = [];
	let rawName = 'host-frame-id';
	const g = {
		Array,
		Promise,
		DOMRect: function DOMRect() {},
		Document: FakeDocument,
		Navigator: FakeNavigator,
		Viewport: FakeViewport,
		MessageEvent: FakeMessageEvent,
		viewport,
		innerWidth: 1024,
		closed: false,
		addEventListener(type, fn, capture) {
			listeners.push({ type, fn, capture });
		},
		_listeners: listeners,
		_setRealReferrer(v) {
			realReferrer = v;
		},
	};
	g.parent = realParent ?? (nested ? g : {});
	g.top = realTop ?? g.parent;
	Object.defineProperty(g, 'frameElement', {
		configurable: true,
		enumerable: true,
		get() {
			return realFrameEl;
		},
	});
	Object.defineProperty(g, 'opener', {
		configurable: true,
		enumerable: true,
		get() {
			return realOpener;
		},
		set() {},
	});
	Object.defineProperty(g, 'name', {
		configurable: true,
		enumerable: true,
		get() {
			return rawName;
		},
		set(v) {
			rawName = v;
		},
	});
	return { g, viewport, FakeDocument, FakeNavigator, FakeMessageEvent };
}

test('FramingModule hides host framing tells for top-level proxied pages and preserves same-origin nested frame behavior', async () => {
	const FramingModule = await loadFramingModule();
	const hostEl = { tagName: 'IFRAME' };
	const hostWindow = { postMessage() {} };
	const proxiedOpener = { __client: { origin: 'https://a.example' } };
	const ctxModule = {
		newRestricted(w) {
			return { restricted: w };
		},
	};

	const { g, viewport, FakeDocument, FakeNavigator, FakeMessageEvent } =
		makeFakeGlobal({
			nested: false,
			realFrameEl: hostEl,
			realOpener: proxiedOpener,
			realParent: hostWindow,
			realTop: hostWindow,
			realReferrer: 'https://host.example/app',
		});

	const decidedReferrers = new WeakMap();
	const client = {
		global: g,
		nested: false,
		sandboxedOpaque: false,
		parent: hostWindow,
		origin: 'https://a.example',
		directory: '/stomp/',
		codec: 'plain',
		names: { client: '__client' },
		sites: null,
		referrerOf(doc) {
			return decidedReferrers.get(doc);
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'ContextModule') return ctxModule;
			return null;
		},
	};

	new FramingModule(client).apply();

	// frameElement is hidden for top-level proxied page
	assert.equal(g.frameElement, null);
	// hostGeometry was invoked because real top !== global
	assert.equal(client._hostGeometryCalled, true);
	// window.name starts empty in host frame and shadows writes
	assert.equal(g.name, '');
	g.name = 'my-tab-slot';
	assert.equal(g.name, 'my-tab-slot');
	// opener pointing to a proxied page is restricted through ContextModule
	assert.deepEqual(g.opener, { restricted: proxiedOpener });
	// viewport.segments delegates to deferred('viewportSegments')
	assert.deepEqual(viewport.segments, [{ name: 'viewportSegments', w: 1024 }]);
	// getInstalledRelatedApps resolves to [] on top-level proxied Navigator
	const nav = new FakeNavigator();
	assert.deepEqual(await nav.getInstalledRelatedApps(), []);

	// document.referrer: host origin hidden, routed URL unrouted, decided referrer wins
	const doc = new FakeDocument();
	assert.equal(doc.referrer, '');
	g._setRealReferrer(
		'https://proxy.example/stomp/html/' +
			encodeURIComponent('https://ref.example/from'),
	);
	assert.equal(doc.referrer, 'https://ref.example/from');
	decidedReferrers.set(doc, 'https://decided.example/');
	assert.equal(doc.referrer, 'https://decided.example/');

	// message filter stops host window messages but allows proxied window and null source
	const msgListener = g._listeners.find(
		(l) => l.type === 'message' && l.capture === true,
	);
	assert.ok(msgListener);
	const makeEvent = (source) => {
		const ev = new FakeMessageEvent();
		ev._source = source;
		ev.stopped = false;
		ev.stopImmediatePropagation = () => {
			ev.stopped = true;
		};
		return ev;
	};
	const hostEv = makeEvent(hostWindow);
	msgListener.fn(hostEv);
	assert.equal(hostEv.stopped, true);

	const stompEv = makeEvent({ postMessage() {}, __client: {} });
	msgListener.fn(stompEv);
	assert.equal(stompEv.stopped, false);

	const portEv = makeEvent(null);
	msgListener.fn(portEv);
	assert.equal(portEv.stopped, false);
});

test('FramingModule preserves nested same-origin frameElement, hides cross-origin/opaque, and keeps host opener hidden', async () => {
	const FramingModule = await loadFramingModule();
	const innerFrameEl = { tagName: 'IFRAME', id: 'inner' };
	const sameParent = {
		postMessage() {},
		__client: { origin: 'https://a.example', sandboxedOpaque: false },
	};
	const hostOpener = { postMessage() {} };
	const { g, FakeNavigator } = makeFakeGlobal({
		nested: true,
		realFrameEl: innerFrameEl,
		realOpener: hostOpener,
		realParent: sameParent,
		realTop: sameParent,
	});
	const client = {
		global: g,
		nested: true,
		sandboxedOpaque: false,
		parent: sameParent,
		origin: 'https://a.example',
		directory: '/stomp/',
		codec: 'plain',
		names: { client: '__client' },
		sites: null,
		referrerOf() {
			return undefined;
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			return null;
		},
	};
	new FramingModule(client).apply();

	// same-origin nested frame sees its frameElement
	assert.equal(g.frameElement, innerFrameEl);
	// host opener (no __client) is hidden
	assert.equal(g.opener, null);
	// nested frame keeps browser rejection for getInstalledRelatedApps
	await assert.rejects(() => new FakeNavigator().getInstalledRelatedApps(), {
		message: 'only top-level',
	});

	// opaque sandbox hides frameElement from parent
	client.sandboxedOpaque = true;
	assert.equal(g.frameElement, null);
	client.sandboxedOpaque = false;
	// cross-origin parent hides frameElement
	sameParent.__client.origin = 'https://b.example';
	assert.equal(g.frameElement, null);
});
