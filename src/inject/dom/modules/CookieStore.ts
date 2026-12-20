import { isSecureURL } from '../../../server/Cookies';
import type {
	CookieStoreMethod,
	CookieStoreMethods,
	CookieView,
} from '../../cookieStoreMethods';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { withStack } from '../../nativeErrors';
import DocumentClient from '../Client';
import { deferred } from '../deferred';
import { CookiesModule } from './Cookies';

const METHODS: CookieStoreMethod[] = ['get', 'getAll', 'set', 'delete'];
const INSECURE_GLOBALS = [
	'cookieStore',
	'CookieStore',
	'CookieChangeEvent',
] as const;
const EMPTY: [] = [];

const withoutHash = (url: URL) => {
	const href = url.href;
	const hash = href.indexOf('#');
	return hash < 0 ? href : href.slice(0, hash);
};

type Method = CookieStoreMethod;

/**
 * The Cookie Store API over the proxy's jar, the one document.cookie reads
 * and writes. The page's `cookieStore` is the browser's own CookieStore (its
 * identity, prototype, `onchange` and event methods are native); its four
 * methods answer from the jar instead of the proxy origin's real cookies,
 * with the browser's results and errors (a call on anything else is the
 * native method's), and the change events are the jar's: the browser's own
 * (about the proxy origin's cookies, which the sync bridge writes) never
 * reach the page, and a change of the jar this document can see (its own
 * writes, a response's Set-Cookie, another document's write, all of which
 * the worker broadcasts) is dispatched as a CookieChangeEvent, one per
 * cookie. A script cannot make an event trusted, so `isTrusted` is false
 * where natively it is true. The API exists only in a secure context: a
 * document whose real URL is not secure has none of it, as natively.
 */
export default class CookieStoreModule extends Module<DocumentClient> {
	apply() {
		const client = this.client;
		const global = client.global as typeof globalThis & Record<string, any>;
		const getter = Reflect.getOwnPropertyDescriptor(global, 'cookieStore');
		const CookieStore = global.CookieStore as Function | undefined;
		const CookieChangeEvent = global.CookieChangeEvent as
			(new (type: string, init: object) => Event) | undefined;
		if (
			!getter?.get ||
			typeof CookieStore !== 'function' ||
			typeof CookieChangeEvent !== 'function'
		)
			return;
		if (!isSecureURL(client.url.url)) {
			for (const name of INSECURE_GLOBALS) Reflect.deleteProperty(global, name);
			return;
		}

		const proxyModule = client.getModule(ProxyModule)!;
		const cookies = client.getModule(CookiesModule)!;
		const store = Reflect.apply(getter.get, global, EMPTY) as EventTarget;
		const prototype = CookieStore.prototype as Record<Method, Function>;
		const nativeAdd = global.EventTarget.prototype.addEventListener;
		const nativeDispatch = global.EventTarget.prototype.dispatchEvent;
		const stopImmediate = global.Event.prototype.stopImmediatePropagation;

		// The browser's events are about the proxy origin's cookies (the sync
		// bridge's answers ride in them): dropped before any page listener.
		// The page reaches the store only through the getter below, so the
		// listener is added at its first read: the browser tells a document
		// of cookie changes only while its store has a listener, and every
		// proxied document listening made each answer of the bridge an event
		// in each of them (apnews.com's top document had 99,000 in 40 s).
		// A capture listener, as one at the target runs before the page's of
		// either phase
		let dropping = false;
		const dropBrowserEvents = () => {
			dropping = true;
			Reflect.apply(nativeAdd, store, [
				'change',
				(event: Event) => {
					if (event.isTrusted) Reflect.apply(stopImmediate, event, EMPTY);
				},
				true,
			]);
		};

		// the four methods and their dictionaries, as the browser answers
		// them, over this document's view of the jar: a deferred part of the
		// bundle (../deferred.ts), made at the page's first call
		let made: CookieStoreMethods | null = null;
		const shared = (): CookieStoreMethods =>
			(made ??= deferred('cookieStoreMethods')({
				global,
				base: () => client.url.toString(),
				refuseURL: (url) =>
					!url || withoutHash(url) !== withoutHash(client.url.url)
						? 'URL must match the document URL'
						: null,
				host: () => client.url.url.hostname,
				jar: () => cookies.jarCookies(),
				store: (write) => cookies.store(write),
				refused: (method) => opaque(method),
				crossSite: () => cookies.crossSite,
				look: () => watch(),
			}));

		// what the page has seen of the jar, from its first look at the API
		const view: CookieView = {
			seen: null,
			watching: null,
			refreshing: false,
			again: false,
		};
		let listening = false;
		const watch = () => {
			if (!listening) {
				listening = true;
				// a change of the jar, once the page has looked: what it changed of
				// what the page has seen is a deferred part (../../cookieStoreMethods.ts
				// cookieChanges), made at the first change after that look; without
				// it no event is dispatched
				cookies.changeListeners.add(() => {
					if (!view.watching) return;
					try {
						void deferred('cookieChanges')({
							view,
							shared,
							cookies,
							store,
							ChangeEvent: CookieChangeEvent,
							dispatchEvent: nativeDispatch,
						});
					} catch (error) {
						// no parts: no change events
					}
				});
			}
			cookies.recordWrites();
			return (view.watching ??= cookies.jarCookies().then(
				(list) => {
					const seen: NonNullable<CookieView['seen']> = new Map();
					for (let i = 0; i < list.length; i++) {
						const cookie = list[i];
						seen.set(cookie.id, cookie);
					}
					view.seen = seen;
				},
				() => {
					// the jar did not answer: the next look asks again, and
					// nothing is reported until it has
					view.watching = null;
				},
			));
		};

		/** a refusal of an opaque origin, as natively */
		const opaque = (method: Method) =>
			client.sandboxedOpaque
				? withStack(
						new global.DOMException(
							`Failed to execute '${method}' on 'CookieStore': Access to the CookieStore API is denied in this context.`,
							'SecurityError',
						),
					)
				: null;

		for (const method of METHODS)
			if (typeof prototype[method] === 'function')
				prototype[method] = proxyModule.wrapFunction(
					prototype[method],
					(target, that, args) =>
						that === store
							? shared().methods[method](args)
							: Reflect.apply(target, that, args),
				);

		// the page's first look at the API starts the record of what it has
		// seen, so a change after it is reported
		Reflect.defineProperty(global, 'cookieStore', {
			...getter,
			get: proxyModule.wrapFunction(getter.get, (target, that, args) => {
				const result = Reflect.apply(target, that, args);
				// (the store this module took while the frame was there is
				// still the getter's once it is removed, where natively the
				// window of a removed frame answers null)
				if (result === store && global.closed) return null;
				if (result === store) {
					if (!dropping) dropBrowserEvents();
					if (!view.watching) watch();
				}
				return result;
			}),
		});
	}
}
