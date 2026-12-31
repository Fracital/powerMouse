import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVisitedModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as VisitedModule } from './src/inject/dom/modules/Visited.ts';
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
				name: 'visited-stubs',
				setup(build) {
					const stubs = [
						[/rewriteHTML$/, 'rewriteHTML'],
						[/StompURL$/, 'StompURL'],
						[/urlShape$/, 'urlShape'],
						[/visited$/, 'visited'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/DOMHooks$/, 'DOMHooks'],
						[/Fragment$/, 'Fragment'],
						[/History$/, 'History'],
						[/MutationObserver$/, 'MutationObserver'],
						[/XMLHttpRequest$/, 'XMLHttpRequest'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							rewriteHTML: `export function routeHTML(u) { return '/stomp/html/' + encodeURIComponent(u.href); }`,
							StompURL: `
								export default class StompURL {
									constructor(u) { this.href = u.href || String(u); }
									static from(u) { return new StompURL(u); }
								}
							`,
							urlShape: `export function queryOf(u) { return u.search || (u.href.includes('?') ? '?' : ''); }`,
							visited: `export function isLinkRoute(u, scope) { return String(u).startsWith(scope + 'link/'); }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `
								export function unrouteURL(_c, u) {
									const s = String(u);
									const m = s.match(/\\/stomp\\/(?:html|link)\\/([^#]+)(#.*)?$/);
									if (!m) return null;
									return decodeURIComponent(m[1]) + (m[2] || '');
								}
							`,
							Client: `
								export default class DocumentClient {}
								export function addDocumentOpenListener() {}
							`,
							deferred: `
								export function deferred(name) {
									if (name === 'navigationRefusal') {
										return (_c, _b, url) => Object.assign(new Error('Refused: ' + url), { name: 'SecurityError' });
									}
									return () => 'redirected';
								}
							`,
							DOMHooks: `
								export const nativeElement = {
									getAttribute(name) { return this._attrs[name] ?? null; },
									setAttribute(name, v) { this._attrs[name] = v; },
								};
								export const nativeEventTarget = {
									addEventListener(type, fn, capture) {
										this._listeners.push({ type, fn, capture: !!capture });
									},
								};
							`,
							Fragment: `export default class FragmentModule {}`,
							History: `export default class HistoryModule {}`,
							MutationObserver: `export function hookWrite(_el, _attrs, fn) { fn(); }`,
							XMLHttpRequest: `export default class XMLHttpRequestModule {}`,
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
	return mod.VisitedModule;
}

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

function makeHarness({ listening = false, listeningNavigate = false } = {}) {
	const historyCalls = [];
	const locCalls = [];
	const timeouts = [];
	let interceptedNative = 0;

	class FakeEvent {
		constructor(cancelable = true) {
			this._cancelable = cancelable;
			this._defaultPrevented = false;
			this._path = [];
		}
		get cancelable() {
			return this._cancelable;
		}
		get defaultPrevented() {
			return this._defaultPrevented;
		}
		preventDefault() {
			this._defaultPrevented = true;
		}
		composedPath() {
			return this._path;
		}
	}
	class FakeDestination {
		constructor(url) {
			this._url = url;
		}
		get url() {
			return this._url;
		}
	}
	class FakeNavigateEvent extends FakeEvent {
		constructor({
			url,
			navigationType = 'push',
			hashChange = false,
			canIntercept = true,
			isTrusted = true,
			downloadRequest = null,
			formData = null,
			cancelable = true,
		}) {
			super(cancelable);
			this._destination = new FakeDestination(url);
			this._navigationType = navigationType;
			this._hashChange = hashChange;
			this._canIntercept = canIntercept;
			this._downloadRequest = downloadRequest;
			this._formData = formData;
			Object.defineProperty(this, 'isTrusted', {
				configurable: true,
				get: () => isTrusted,
			});
		}
		get destination() {
			return this._destination;
		}
		get navigationType() {
			return this._navigationType;
		}
		get hashChange() {
			return this._hashChange;
		}
		get canIntercept() {
			return this._canIntercept;
		}
		get downloadRequest() {
			return this._downloadRequest;
		}
		get formData() {
			return this._formData;
		}
		intercept() {
			interceptedNative++;
			return 'intercepted';
		}
	}
	class FakeNavigation {
		constructor() {
			this._listeners = [];
			this._handlers = {
				onnavigate: null,
				onnavigatesuccess: null,
				onnavigateerror: null,
				oncurrententrychange: null,
			};
		}
		get onnavigate() {
			return this._handlers.onnavigate;
		}
		get onnavigatesuccess() {
			return this._handlers.onnavigatesuccess;
		}
		get onnavigateerror() {
			return this._handlers.onnavigateerror;
		}
		get oncurrententrychange() {
			return this._handlers.oncurrententrychange;
		}
	}
	class FakeElement {
		constructor(localName, attrs = {}) {
			this.localName = localName;
			this._attrs = { ...attrs };
		}
	}

	const navigation = new FakeNavigation();
	const history = {};
	const nativePush = function (state, title, url) {
		historyCalls.push(['push', state, title, url]);
	};
	const nativeReplace = function (state, title, url) {
		historyCalls.push(['replace', state, title, url]);
	};
	const location = {
		protocol: 'https:',
		href:
			'https://proxy.example/stomp/html/' +
			encodeURIComponent('https://a.example/page'),
		assign(u) {
			locCalls.push(['assign', u]);
		},
		replace(u) {
			locCalls.push(['replace', u]);
		},
	};
	const g = {
		Date,
		Event: FakeEvent,
		Element: FakeElement,
		NavigateEvent: FakeNavigateEvent,
		NavigationDestination: FakeDestination,
		navigation,
		history,
		location,
		_listeners: [],
		setTimeout(fn) {
			timeouts.push(fn);
			return timeouts.length;
		},
	};
	const state = { listening, listeningNavigate };
	const tracker = {
		track() {},
		listening: () => state.listening,
		listeningFor: (_t, name) => name === 'navigate' && state.listeningNavigate,
	};
	const pageURL = new URL('https://a.example/page');
	const client = {
		global: g,
		scope: '/stomp/',
		config: {},
		nestedRoute: false,
		url: { url: pageURL, href: pageURL.href },
		location: { url: pageURL },
		originOf: () => 'https://proxy.example',
		linkRoute: (u) => '/stomp/link/' + encodeURIComponent(u.href),
		refusedURI: () => null,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'HistoryModule')
				return {
					native: { pushState: nativePush, replaceState: nativeReplace },
				};
			if (Mod.name === 'XMLHttpRequestModule') return { listeners: tracker };
			return null;
		},
	};

	return {
		g,
		client,
		navigation,
		history,
		nativePush,
		historyCalls,
		locCalls,
		timeouts,
		state,
		FakeEvent,
		FakeElement,
		FakeNavigateEvent,
		getInterceptedNative: () => interceptedNative,
	};
}

test('VisitedModule handles pushState, navigationRoute, navigate fragment rewriting, canIntercept/intercept guards, and click link rewriting', async () => {
	const VisitedModule = await loadVisitedModule();
	const h = makeHarness();
	const mod = new VisitedModule(h.client);
	mod.apply();

	// navigationRoute uses link route for other paths, plain route for self/fragment
	const other = new URL('https://a.example/next');
	assert.equal(
		h.client.navigationRoute(other),
		'/stomp/link/' + encodeURIComponent(other.href),
	);
	const frag = new URL('https://a.example/page#top');
	assert.equal(
		h.client.navigationRoute(frag),
		'/stomp/html/' + encodeURIComponent(frag.href),
	);

	// pushState runs two-step link route + replaceState when not observing
	const handled = mod.pushState(
		h.nativePush,
		h.history,
		[{ s: 1 }, '', '/stomp/html/' + encodeURIComponent(other.href)],
		other,
	);
	assert.equal(handled, true);
	assert.deepEqual(h.historyCalls, [
		[
			'push',
			{ s: 1 },
			'',
			'https://proxy.example/stomp/link/' + encodeURIComponent(other.href),
		],
		['replace', { s: 1 }, '', '/stomp/html/' + encodeURIComponent(other.href)],
	]);

	// pushState returns false when page observes navigation
	h.state.listening = true;
	assert.equal(
		mod.pushState(h.nativePush, h.history, [null, '', '/x'], other),
		false,
	);
	h.state.listening = false;

	// navigate event turns same-document link-route push into pushState(link)+replaceState(at)+location.replace(frag)
	const navListener = h.navigation._listeners.find(
		(l) => l.type === 'navigate',
	);
	assert.ok(navListener);
	h.historyCalls.length = 0;
	const fragLink =
		'https://proxy.example/stomp/link/' + encodeURIComponent(frag.href);
	const fragEv = new h.FakeNavigateEvent({ url: fragLink });
	navListener.fn(fragEv);
	assert.equal(fragEv.defaultPrevented, true);
	assert.deepEqual(h.historyCalls, [
		['push', null, '', fragLink],
		['replace', null, '', h.g.location.href],
	]);
	assert.deepEqual(h.locCalls, [
		[
			'replace',
			'https://proxy.example/stomp/html/' + encodeURIComponent(frag.href),
		],
	]);

	// canIntercept enforces real origin; intercept refuses cross-origin, skips link route, forwards same-origin plain
	const samePlain =
		'https://proxy.example/stomp/html/' + encodeURIComponent(other.href);
	const crossPlain =
		'https://proxy.example/stomp/html/' +
		encodeURIComponent('https://b.example/other');
	const sameEv = new h.FakeNavigateEvent({ url: samePlain });
	const crossEv = new h.FakeNavigateEvent({ url: crossPlain });
	const linkEv = new h.FakeNavigateEvent({
		url: 'https://proxy.example/stomp/link/' + encodeURIComponent(other.href),
	});
	assert.equal(sameEv.canIntercept, true);
	assert.equal(crossEv.canIntercept, false);
	assert.equal(sameEv.intercept(), 'intercepted');
	assert.equal(h.getInterceptedNative(), 1);
	assert.equal(linkEv.intercept(), undefined);
	assert.equal(h.getInterceptedNative(), 1);
	assert.throws(() => crossEv.intercept(), {
		name: 'SecurityError',
		message: 'Refused: https://b.example/other',
	});

	// click listener rewrites a[href] from link route to plain route while observing and restores in timeout
	h.state.listening = true;
	h.state.listeningNavigate = true;
	const clickListener = h.g._listeners.find(
		(l) => l.type === 'click' && l.capture,
	);
	assert.ok(clickListener);
	const linkHref =
		'https://proxy.example/stomp/link/' + encodeURIComponent(other.href);
	const anchor = new h.FakeElement('a', { href: linkHref });
	const clickEv = new h.FakeEvent(true);
	clickEv._path = [anchor];
	clickListener.fn(clickEv);
	assert.equal(
		anchor._attrs.href,
		'/stomp/html/' + encodeURIComponent(other.href),
	);
	assert.equal(h.timeouts.length, 1);
	h.timeouts[0]();
	assert.equal(anchor._attrs.href, linkHref);
});
