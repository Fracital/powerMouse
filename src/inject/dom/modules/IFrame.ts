import { parseConfig } from '../../../config';
import { RUNTIME_GLOBAL } from '../../../extensions/types';
import { FRESH_FRAME_EVENT } from '../../../freshFrame';
import { routeHTML } from '../../../rewriteHTML';
import StompURL from '../../../StompURL';
import { CSP_FACTS, FRESH_RETURN_ROUTE } from '../../../transport/messages';
import { fastCanonicalOrigin } from '../../../urlShape';
import { isLinkRoute } from '../../../visited';
import Module from '../../Module';
import ProxyModule from '../../modules/Proxy';
import { scopePrefix, unrouteURL } from '../../modules/Unroute';
import DocumentClient, { addDocumentOpenListener } from '../Client';
import { deferred } from '../deferred';
import type { DeferredParts } from '../deferredParts';
import { addClientModules } from '../document';
import {
	containerOf,
	destinationURL,
	frameDestination,
	frameWindow,
	freshFrame,
	recordFresh,
	swappingFrames,
} from '../freshContext';
import { baseTarget, clickedLink } from '../links';
import { pageSandbox, sandboxTokens } from '../sandbox';
import ContextModule, { initialBlank, isStomp } from './Context';
import { nativeElement } from './DOMHooks';
import { hiddenMutation, markerPrefix } from './MutationObserver';
import NavigationHintModule from './NavigationHint';

const ABOUT_BLANK_RE = /^\s*about:blank\s*$/i;
const isAboutBlank = (value: string): boolean =>
	value === 'about:blank' || (value.length >= 11 && ABOUT_BLANK_RE.test(value));
const INLINE_TOKEN_RE = /\/inline:([\w-]{22})\//;
const isHttpProtocol = (protocol: string): boolean =>
	protocol === 'http:' || protocol === 'https:';
const isHttpOrDataProtocol = (protocol: string): boolean =>
	protocol === 'http:' || protocol === 'https:' || protocol === 'data:';
const REFUSED_INVALID_RE = /^https:\/\/[^/]*\.refused\.invalid[:/]/;

export default class IFrameModule extends Module<DocumentClient> {
	apply() {
		const moduleClient = this.client;
		const realm = moduleClient.global;
		const proxyModule = moduleClient.getModule(ProxyModule)!;

		const injectContext = (context: typeof globalThis, navigated = false) => {
			if (moduleClient.names.client in context) return;
			// an about:blank another page navigated this window to, which is of
			// that page's origin: that page's bundle (src/isolation.ts `blank`)
			const navigator = navigated ? null : moduleClient.navigatorOf(context);
			if (navigator && navigator !== moduleClient) {
				navigator.injectNavigated?.(context);
				return;
			}

			// the document is its creator's, and so is its script policy
			// (src/csp.ts): the client takes what this one was told
			Reflect.defineProperty(context, CSP_FACTS, {
				value: { ...moduleClient.scriptFacts },
				configurable: true,
			});
			const client = new DocumentClient(
				parseConfig(moduleClient.config, moduleClient.codec.key),
				context,
			);
			// (the about:blank is this document's origin, and the browser keeps
			// its window for a document of the proxy's: DocumentClient keptFor)
			client.keptFor = moduleClient.originKey;
			// its base URL is this document's while it is on about:blank, and
			// a removed frame can no longer reach its parent to ask
			client.noteCreator(moduleClient);

			addClientModules(client);

			Reflect.defineProperty(context, moduleClient.names.client, {
				value: client,
				configurable: false,
				enumerable: false,
			});
		};

		// a javascript: URL a frame navigates to runs in the frame's own
		// window: an iframe's initial about:blank, which nothing injected when
		// the page never read its contentWindow (`iframe.src = 'javascript:...'`
		// on a fresh frame). Or in a window a link or a form of this page
		// opened by its target (`<a target="name" href="javascript:...">`),
		// which no call of the page's made: it is on its initial about:blank,
		// this page is its opener (whose document it is: DocumentClient url).
		// Only a child or such a popup of this page, so a page
		// cannot have another document's window injected with its bundle
		moduleClient.injectNavigated = (context) => {
			injectContext(context, true);
			const client = (context as Record<string, any>)[
				moduleClient.names.client
			] as DocumentClient | undefined;
			if (client && !client.applied) client.apply();
		};
		// This document, which the browser put in the window of an initial
		// about:blank a client of another origin was made for (its parent or
		// opener reached it while it waited for this document): it never
		// runs there. Natively it would have a window of its own, so it goes
		// to a fresh browsing context (freshContext.ts), as a redirect to
		// another origin does (src/freshFrame.ts), else (a popup) is loaded
		// again, which the browser gives a window of its own. The shell asks
		// before anything of the document runs (src/htmlShell.ts); a
		// Location's members are its own, which no page replaces
		moduleClient.leaveKept = () => {
			const href = realm.location.href;
			const container = containerOf(realm, moduleClient.names.client);
			if (container?.parent.freshFrame?.(container.element, href)) return;
			realm.location.replace(href);
		};
		moduleClient.injectChild = (context) => {
			const self = realm as unknown;
			const popup =
				Reflect.get(context, 'parent') === (context as unknown) &&
				Reflect.get(context, 'opener') === self &&
				initialBlank(context);
			if (Reflect.get(context, 'parent') !== self && !popup) return;
			injectContext(context);
			const client = (context as Record<string, any>)[
				moduleClient.names.client
			] as DocumentClient;
			if (client.applied) return;
			if (popup) {
				moduleClient.openedWindows.add(context);
				// (the violations of its document are its console's)
				try {
					deferred('policyChecks').openedConsole(context);
				} catch (error) {
					// none
				}
			}
			client.apply();
		};

		// a Document Picture-in-Picture window, which Chrome opens only for a
		// top-level document (a proxied popup the browser opened), is
		// injected as this page's about:blank popup is (../pictureWindows.ts)
		if (
			(realm as unknown as Record<string, unknown>).DocumentPictureInPicture &&
			(realm.top as unknown) === realm
		)
			deferred('pictureWindows')(
				realm as unknown as Record<string, any>,
				(target, handler) => proxyModule.wrapFunction(target, handler),
				injectContext,
				moduleClient.names.client,
			);

		// The extensions' runtime, when the shell loaded one, runs the
		// content scripts of the local documents this one makes (an
		// about:blank, about:srcdoc, blob: or data: frame's, whose URL is none
		// a pattern matches: Chrome matches its creator's). Such a document
		// tells its creator once the inject runs there: an about:blank one at
		// once, one with a shell of its own once its document is opened for
		// its markup (an open drops the window's listeners)
		const runtime = (realm as unknown as Record<string, unknown>)[
			RUNTIME_GLOBAL
		] as { localDocument?: unknown } | undefined;
		if (typeof runtime?.localDocument === 'function')
			moduleClient.localDocument =
				runtime.localDocument as DocumentClient['localDocument'];
		if (moduleClient.nested) {
			const href = realm.location.href;
			// (a blob: or data: document is the worker's inline one: a data:
			// one's shell names its URL, a blob: one reads its creator's, and the
			// realm that minted it knows its blob: URL by the route's token)
			const inline =
				href !== 'about:blank' && href !== 'about:srcdoc'
					? INLINE_TOKEN_RE.exec(realm.location.pathname)
					: null;
			const shown = inline ? moduleClient.locationHref : '';
			const own =
				href === 'about:blank' || href === 'about:srcdoc'
					? href
					: shown.startsWith('data:')
						? shown
						: inline
							? (moduleClient.creatorClient()?.inlineBlobs?.get(inline[1]) ??
								null)
							: null;
			if (own !== null) {
				const tell = () =>
					moduleClient
						.creatorClient()
						?.localDocument?.(realm, own, hiddenMutation);
				if (href === 'about:blank') queueMicrotask(tell);
				else {
					let told = false;
					addDocumentOpenListener(realm, () => {
						if (told) return;
						told = true;
						tell();
					});
				}
			}
		}

		const windowModule = moduleClient.getModule(ContextModule)!;

		// a popup the page opens without a URL (about:blank) is a document
		// nobody fetched: inject it like a child frame, so what the page writes
		// into it is rewritten; the page gets the window as a top-level page
		// would. Wraps the DOMHooks hook, which routed the URL (or handed a
		// tab to the host and returned null).
		realm.open = proxyModule.wrapFunction(realm.open, (target, that, args) => {
			const page = args[0] === undefined ? undefined : String(args[0]);
			if (page !== undefined) args[0] = page;
			// the popup's first navigation is decided by this document's
			// opener policy facts (src/coop.ts), told before it starts
			try {
				if (page !== undefined) {
					const url = new URL(page, moduleClient.baseHref);
					if (isHttpProtocol(url.protocol))
						moduleClient
							.getModule(NavigationHintModule)
							?.hint(url.href, undefined, undefined, true);
				}
			} catch (error) {
				// no URL: nothing navigates
			}
			// a document of another origin than a top-level page with COOP
			// same-origin opens every popup without an opener (../openerFacts.ts)
			let alone = false;
			try {
				alone = deferred('opensWithoutOpener')(moduleClient);
			} catch (error) {
				// a top of another real origin: none of the proxy's
			}
			if (alone) {
				const features =
					args[2] === undefined || args[2] === null ? '' : String(args[2]);
				args = [
					args[0],
					args[1],
					features ? `${features},noopener` : 'noopener',
				];
			}
			const opened = Reflect.apply(target, that, args) as
				typeof globalThis | null;
			if (!opened) return opened;
			// a window this page opened it may navigate, sandboxed or not (whether
			// it is held as itself is decided where it is handed out)
			moduleClient.openedWindows.add(opened);
			// (one on its way to another origin: left as the browser made it,
			// the page gets its stand-in, ContextModule pendingForeign)
			let away: unknown = null;
			try {
				if (opened.location.href === 'about:blank') {
					away = windowModule.pendingForeign(opened, page);
					if (!away) {
						injectContext(opened);
						if (
							!(opened as Record<string, any>)[moduleClient.names.client]!
								.applied
						)
							(opened as Record<string, any>)[
								moduleClient.names.client
							]!.apply();
					}
				}
			} catch (error) {
				// cross-origin: not ours to inject
			}
			if (away) return away;
			// the window as the page may hold it: one of its own origin as
			// itself, wherever it navigates later (its messages' source is
			// this object), one of another site (an existing frame by name,
			// or one whose next document is the URL given) restricted
			if (!isStomp(opened, moduleClient.names.client)) {
				windowModule.hold(opened);
				return opened;
			}
			return windowModule.pending(opened, page);
		});

		// the document an embedding element hands out, as its window is: the
		// document of a window this page may hold as itself, null for one of
		// another site (the browser's own answer across origins)
		const reachableDocument = (document: Document | null) => {
			if (!document) return document;
			const view = document.defaultView as typeof globalThis | null;
			if (!view) return document;
			const reached = windowModule.newRestricted(view);
			if (windowModule.restrictedContexts.has(reached)) return null;
			// a window this page held before the frame got a fresh context
			// stands for the frame's window, whose document is another
			// origin's (freshContext.ts)
			if (reached !== view && isStomp(view, moduleClient.names.client))
				return null;
			return document;
		};
		const hookSVGDocument = (prototype: object, native: Function) =>
			Reflect.defineProperty(prototype, 'getSVGDocument', {
				configurable: true,
				enumerable: true,
				writable: true,
				value: proxyModule.wrapFunction(native, (target, that, args) =>
					reachableDocument(Reflect.apply(target, that, args)),
				),
			});
		// <embed> has no contentWindow, only this
		const embed = realm.HTMLEmbedElement?.prototype as
			{ getSVGDocument?: unknown } | undefined;
		if (embed && typeof embed.getSVGDocument === 'function')
			hookSVGDocument(embed, embed.getSVGDocument);

		// a frame whose document is an opaque origin natively: the page
		// sandboxed it without allow-same-origin (its value is in the marker),
		// or this document is opaque itself. Never injected from this side (its
		// own shell injects it), restricted like a frame of another origin
		const sandboxedOpaque = (element: Element) => {
			if (moduleClient.sandboxedOpaque) return true;
			const sandbox = pageSandbox(element, markerPrefix());
			return (
				sandbox !== null && !sandboxTokens(sandbox).has('allow-same-origin')
			);
		};

		// A child window still on its initial about:blank runs nothing of
		// ours, and the page can reach it without a read the inject mediates
		// (a literal name, `frames.x`; a native copy of the window's
		// children): its own natives then hand the page what the hooks would
		// not, its evaluator above all, which runs code with the browser's
		// `top`. So every frame is injected as it connects, as reading its
		// contentWindow injects it: from every insertion hook and markup
		// setter, from the preamble of every parser-inserted inline script
		// (the parser runs it inside the write that made the frame), and from
		// an observer for the rest (records arrive before the next task). A
		// walk of the window's children, so its cost is the number of frames,
		// not the size of what was inserted.
		// whether a frame element names a document of its own to load (the
		// real attribute: a hook writes routes and markers into it)
		const loadsDocument = (element: Element): boolean => {
			const src = Reflect.apply(
				nativeElement.getAttribute,
				element,
				['src'],
			) as string | null;
			if (src !== null && src !== '' && !isAboutBlank(src)) return true;
			const srcdoc = Reflect.apply(
				nativeElement.getAttribute,
				element,
				['srcdoc'],
			) as string | null;
			if (srcdoc !== null && srcdoc !== '') return true;
			const data = Reflect.apply(
				nativeElement.getAttribute,
				element,
				['data'],
			) as string | null;
			return data !== null && data !== '' && !isAboutBlank(data);
		};
		const sweepChild = (context: typeof globalThis) => {
			try {
				if (moduleClient.names.client in context || !initialBlank(context))
					return;
				const element = Reflect.get(context, 'frameElement') as Element | null;
				if (
					element &&
					(moduleClient.opaqueFrames.has(element) ||
						sandboxedOpaque(element) ||
						// a frame on its way to a document (a src, a srcdoc) is
						// about to leave its about:blank: the browser keeps the
						// Window for a document of this origin, and that document
						// would run this page's client, not its own. The page
						// reaches it as the frame of its next document, which its
						// own shell injects (a read of contentWindow before then
						// still injects it, as it always did)
						loadsDocument(element))
				)
					return;
				if (Reflect.get(context, 'parent') !== (realm as unknown)) return;
			} catch (error) {
				// a window of another real origin, or one being torn down
				return;
			}
			injectContext(context);
			const client = (context as Record<string, any>)[
				moduleClient.names.client
			];
			if (client && !client.applied) client.apply();
		};
		const global = realm;
		moduleClient.sweepFrames = () => {
			// a document that runs no script of the page (a sandbox without
			// allow-scripts) has no code that could reach a child's realm, and
			// a client in the child would guard that child's own document
			const count = global.length;
			if (!count || !moduleClient.allows('allow-scripts')) return;
			for (let index = 0; index < count; index++) {
				let child: typeof globalThis | undefined;
				try {
					child = (global as unknown as Record<number, typeof globalThis>)[
						index
					];
				} catch (error) {
					continue;
				}
				if (child) sweepChild(child);
			}
		};
		// the native observer: the MutationObserver module wraps the page's,
		// and is added after this one
		const NativeMutationObserver = global.MutationObserver;
		if (typeof NativeMutationObserver === 'function') {
			const observer = new NativeMutationObserver(() =>
				moduleClient.sweepFrames?.(),
			);
			const observe = () =>
				observer.observe(global.document, { childList: true, subtree: true });
			observe();
			// document.open() keeps the document node, but a written document
			// may be a new one in this window's realm
			addDocumentOpenListener(global, observe);
		}

		const reachable = (context: typeof globalThis): boolean => {
			try {
				Reflect.get(context, 'document');
				return true;
			} catch (error) {
				return false;
			}
		};

		// the three elements that embed a document the page can reach: iframe,
		// the frameset's frame, and object with an HTML or SVG document (embed
		// exposes none of this)
		const embedders = [
			realm.HTMLIFrameElement,
			realm.HTMLFrameElement,
			realm.HTMLObjectElement,
		].filter((ctor) => typeof ctor === 'function');

		// A frame's load event for the shell its document still is: the
		// shell writes the page at the end tag of its last element, or from
		// a timer where no network parser reads it (DocumentClient.loadHTML),
		// and when Chrome runs the shell's load task first the element fires
		// `load` twice, for the shell and for the page, where natively it
		// fires once, for the page. The first is kept from the page, before
		// any listener of its own: a capture listener of the document's (a
		// load event's path ends there, never at the window), added before
		// the page's first script and again after each open, which erases
		// the document's listeners
		const nativeContentWindows = embedders.map(
			(ctor) =>
				[
					ctor,
					Reflect.getOwnPropertyDescriptor(ctor.prototype, 'contentWindow')
						?.get,
				] as const,
		);
		const stopImmediate = global.Event.prototype.stopImmediatePropagation;
		const onLoad = (event: Event) => {
			const target = event.target;
			if (!target) return;
			for (let index = 0; index < nativeContentWindows.length; index++) {
				const entry = nativeContentWindows[index];
				const get = entry[1];
				if (!get || !(target instanceof entry[0])) continue;
				// the empty context a frame given a fresh one starts on
				// (freshContext.ts): its load is the inject's own
				if (swappingFrames.has(target as Element)) {
					swappingFrames.delete(target as Element);
					Reflect.apply(stopImmediate, event, []);
					return;
				}
				try {
					const child = get.call(target) as Record<string, any> | null;
					if (child?.[moduleClient.names.client]?.shellPending === true)
						Reflect.apply(stopImmediate, event, []);
				} catch (error) {
					// another origin's document: not a shell of ours
				}
				return;
			}
		};
		const shellLoads = () =>
			global.document.addEventListener('load', onLoad, true);
		shellLoads();
		addDocumentOpenListener(global, shellLoads);

		// a frame's navigation its site redirected to another origin: the
		// worker's document in the frame asks for a fresh context here
		// (src/freshFrame.ts), for a route of the proxy's scope alone
		const onFreshFrame = (event: Event) => {
			const target = event.target as Element;
			if (
				!(target instanceof global.HTMLIFrameElement) &&
				!(target instanceof global.HTMLFrameElement)
			)
				return;
			Reflect.apply(stopImmediate, event, []);
			const to = (event as CustomEvent).detail;
			if (
				typeof to === 'string' &&
				to.startsWith(scopePrefix(moduleClient)) &&
				moduleClient.freshFrame?.(target, to)
			)
				event.preventDefault();
		};
		const freshFrameAsked = () =>
			global.document.addEventListener(FRESH_FRAME_EVENT, onFreshFrame, true);
		freshFrameAsked();
		addDocumentOpenListener(global, freshFrameAsked);

		// A frame of this document that is to show another origin's document
		// gets a fresh browsing context first (freshContext.ts): asked by the
		// frame's own document, which may run another bundle
		moduleClient.freshFrame = (element, routed, formData, page) => {
			const old = frameWindow(element);
			if (!freshFrame(element, routed, formData)) return false;
			recordFresh(
				moduleClient,
				element,
				old,
				page ??
					(routed === null ? '' : (unrouteURL(moduleClient, routed) ?? routed)),
				(native, hook) =>
					proxyModule.wrapFunction(native, (target, that, args) => hook(args)),
			);
			return true;
		};

		// This document, when it is a frame still on its initial about:blank
		// (which fires no navigate event): a navigation of it to another
		// origin (its location set, window.open or a link or form aimed at
		// it by name) gets its fresh context here, as the src setter does
		// (DOMAttributes)
		moduleClient.freshTo = (destination, formData, empty) => {
			if (!isHttpOrDataProtocol(destination.protocol)) return false;
			if (!initialBlank(global)) return false;
			const origin =
				destination.protocol === 'data:' ? null : destination.origin;
			if (origin === moduleClient.originKey) return false;
			const container = containerOf(global, moduleClient.names.client);
			if (!container?.parent.freshFrame) return false;
			return container.parent.freshFrame(
				container.element,
				empty
					? null
					: routeHTML(
							new StompURL(destination, moduleClient.url),
							moduleClient.url,
							moduleClient.config,
							false,
							moduleClient.nestedRoute,
						),
				formData,
				destination.href,
			);
		};

		// a link or form of this document aimed by name at a frame of it still
		// on its initial about:blank: decided once the page's own listeners
		// had the event (one may cancel it), as the browser does, by a
		// deferred part (../siteAcross.ts blankLink and blankSubmission),
		// which a link or form aimed by name at a frame of this document
		// needs. Without it the link or the submit event navigates nothing
		// and submit() throws
		const blankElement = (name: string | null) =>
			!name || name.startsWith('_') ? null : moduleClient.frameNamed(name);
		const onClick = (event: MouseEvent) => {
			if (!global.length) return;
			if (event.button !== 0 || event.ctrlKey || event.metaKey) return;
			if (event.shiftKey || event.altKey) return;
			const link = clickedLink(global, event);
			if (!link || link.hasAttribute('download')) return;
			const element = blankElement(
				link.getAttribute('target') || baseTarget(global.document),
			);
			if (!element) return;
			let blankLink: DeferredParts['blankLink'];
			try {
				blankLink = deferred('blankLink');
			} catch (error) {
				event.preventDefault();
				return;
			}
			blankLink(moduleClient, event, link, element);
		};
		// a form's submission (its submit event, or submit(), which fires none)
		const submission = (
			form: HTMLFormElement,
			submitter: HTMLButtonElement | HTMLInputElement | null,
			event: Event | null,
		) => {
			if (!global.length) return;
			const element = blankElement(
				(submitter?.hasAttribute('formtarget')
					? submitter.getAttribute('formtarget')
					: form.getAttribute('target')) || baseTarget(global.document),
			);
			if (element)
				deferred('blankSubmission')(
					moduleClient,
					form,
					submitter,
					element,
					event,
				);
		};
		const onSubmit = (event: Event) => {
			const form = event.target;
			if (!(form instanceof global.HTMLFormElement)) return;
			try {
				submission(
					form,
					(event as SubmitEvent).submitter as
						HTMLButtonElement | HTMLInputElement | null,
					event,
				);
			} catch (error) {
				// no part: the submission goes nowhere
				event.preventDefault();
			}
		};
		const listenTargets = () => {
			global.addEventListener('click', onClick, true);
			global.addEventListener('submit', onSubmit, true);
		};
		listenTargets();
		addDocumentOpenListener(global, listenTargets);
		global.HTMLFormElement.prototype.submit = proxyModule.wrapFunction(
			global.HTMLFormElement.prototype.submit,
			(target, that, args) => {
				if (that instanceof global.HTMLFormElement)
					submission(that, null, null);
				return Reflect.apply(target, that, args);
			},
		);

		// This document, when it is a frame: a navigation of its own context
		// to another origin's document is cancelled before anything of that
		// document arrives, and its parent gives the frame a fresh context
		// with the same request (a link, a form, a location write, the
		// parent's src, another frame's location or named target: every
		// navigation whose initiator is a proxied document, which is the
		// proxy's origin, fires `navigate` here first). Heard before any
		// listener of the page's
		this.#guardNavigations();

		for (const ctor of embedders) {
			const getContentWindowDescriptor = Reflect.getOwnPropertyDescriptor(
				ctor.prototype,
				'contentWindow',
			);
			const getContentDocumentDescriptor = Reflect.getOwnPropertyDescriptor(
				ctor.prototype,
				'contentDocument',
			);
			if (
				!getContentWindowDescriptor?.get ||
				!getContentDocumentDescriptor?.get
			)
				continue;

			const getContentWindow = (element: Element) => {
				const context = getContentWindowDescriptor.get!.call(element) as
					typeof globalThis | null;

				// a navigation the browser did not show (a document its
				// embedder's policy refused, a network error) leaves the
				// browser's own error document: of another origin to everyone,
				// as natively, and nothing of this page's to inject (the site
				// pool: another slot's document too, restricted as without a
				// pool, ContextModule)
				if (context && !reachable(context))
					return this.client.sites
						? // the frame's window as every other path answers it, the
							// window this realm held before a fresh context included
							windowModule.newRestricted(context)
						: windowModule.restrictOpaque(context);

				if (
					context &&
					(moduleClient.opaqueFrames.has(element) || sandboxedOpaque(element))
				)
					// an opaque (data:) document: another origin from here, never
					// injected by this page (its own shell injects it)
					return windowModule.restrictOpaque(context);

				// just call stomp: a frame on its way to its call page (its
				// initial about:blank, which the browser keeps for the call page
				// of this origin) or on it. Injected, the call page would run
				// in this document's realm, its hooks and all, and never take
				// its call; raw, the page would hold a window that runs nothing
				// of the proxy's. Another origin's to the page until the frame's
				// document is written (the next read hands that one out)
				if (context && moduleClient.callPending?.(element, context))
					return windowModule.restrictOpaque(context);

				if (context) {
					moduleClient.heldBlank?.(element, context);
					// still on its initial about:blank while the document its src
					// names is on the way: that document decides, and one of
					// another origin finds the window as the browser made it
					// (ContextModule pendingForeign)
					const blank = initialBlank(context);
					const destination = blank
						? frameDestination(moduleClient, element)
						: undefined;
					const away =
						!(moduleClient.names.client in context) &&
						windowModule.pendingForeign(context, destination, !blank);
					if (away) return away;
					injectContext(context);

					const restricted = blank
						? windowModule.pending(context, destination)
						: windowModule.newRestricted(context);
					if (
						!(context as Record<string, any>)[moduleClient.names.client]!
							.applied
					) {
						(context as Record<string, any>)[
							moduleClient.names.client
						]!.apply();
					}

					return restricted;
				}

				return null;
			};

			Reflect.defineProperty(ctor.prototype, 'contentWindow', {
				configurable: true,
				enumerable: true,
				get: proxyModule.wrapFunction(
					getContentWindowDescriptor.get,
					(target, that) => getContentWindow(that),
				),
			});

			// getSVGDocument() hands out the document like contentDocument (an
			// SVG one): never another site's
			const getSVGDocument = (ctor.prototype as { getSVGDocument?: unknown })
				.getSVGDocument;
			if (typeof getSVGDocument === 'function')
				hookSVGDocument(ctor.prototype, getSVGDocument);

			Reflect.defineProperty(ctor.prototype, 'contentDocument', {
				configurable: true,
				enumerable: true,
				get: proxyModule.wrapFunction(
					getContentDocumentDescriptor.get,
					(target, that) => {
						const context = getContentWindow(that);

						if (!context || windowModule.restrictedContexts.has(context)) {
							return null;
						}
						// the window this page held before the frame got a fresh
						// context, which stands for the frame's window now: its
						// document is another origin's (freshContext.ts)
						if (
							(context as unknown) !==
							getContentWindowDescriptor.get!.call(that)
						)
							return null;
						// the site pool: another origin's document, which the
						// browser does not hand out
						if (this.client.sites && !reachable(context)) return null;

						return context.document;
					},
				),
			});
		}
	}
	/** the frame element of this document's window in its parent, and the parent's client */
	#container(): { element: Element; parent: DocumentClient } | null {
		return containerOf(this.client.global, this.client.names.client);
	}
	#guardNavigations() {
		const client = this.client;
		const global = client.global as typeof globalThis & {
			navigation?: EventTarget;
		};
		const navigation = global.navigation;
		if (!navigation || (global.parent as unknown) === (global as unknown))
			return;
		global.EventTarget.prototype.addEventListener.call(
			navigation,
			'navigate',
			(event: Event) => {
				const navigate = event as Event & {
					cancelable: boolean;
					navigationType: string;
					hashChange: boolean;
					downloadRequest: string | null;
					formData: FormData | null;
					sourceElement?: Element | null;
					destination: { url: string; sameDocument: boolean };
				};
				if (
					!navigate.cancelable ||
					navigate.destination.sameDocument ||
					navigate.hashChange ||
					navigate.downloadRequest !== null ||
					navigate.navigationType === 'traverse' ||
					navigate.navigationType === 'reload'
				)
					return;
				// the page reads the destination unrouted (Readback); the
				// browser's is the route the navigation goes to
				let routed = destinationURL(navigate.destination);
				if (!routed) return;
				// where the inject sent a navigation the page's own policy
				// refuses (DocumentClient refusalURL, no route): the browser
				// refuses it in this context, by this document's policies and
				// its parent's, and reports it where it does natively
				if (
					routed.includes('.refused.invalid') &&
					REFUSED_INVALID_RE.test(routed)
				)
					return;
				let origin: string;
				let page: URL;
				const raw = unrouteURL(client, routed) ?? routed;
				if (!raw || raw.indexOf(':') === -1) return;
				try {
					page = new URL(raw);
					if (!isHttpOrDataProtocol(page.protocol)) return;
					origin = page.origin;
					// a link route (src/visited.ts) takes its kind of route from
					// the navigation's referrer, which the fresh context's is not
					// (its parent's): this frame's own route instead. A fresh
					// context's first document makes no history entry, so no
					// visit is recorded either way
					if (isLinkRoute(routed, scopePrefix(client)))
						routed = routeHTML(
							new StompURL(page, client.url),
							client.url,
							client.config,
							false,
							client.nestedRoute,
						);
				} catch (error) {
					return;
				}
				if (origin === client.originKey) return;
				const container = this.#container();
				if (!container) return;
				// The parent's frame-src judges the navigation before the frame
				// goes anywhere, as natively (NavigationHint, whose own listener
				// this one keeps the event from): one it refuses goes to a
				// refusal URL in this context, and the worker is told what
				// judges the later hops of one that goes on
				if (
					client
						.getModule(NavigationHintModule)
						?.judgeFrame(event, page.href) === true
				)
					return;
				event.preventDefault();
				event.stopImmediatePropagation();
				const formData = navigate.formData;
				// in the parent's realm, once this event is over: the frame is
				// taken out of its document, this one with it
				const again = () =>
					container.parent.global.setTimeout(() =>
						container.parent.freshFrame?.(container.element, routed, formData),
					);
				// the request is the parent's element's now: the worker takes
				// this document for its referrer and initiator, as it was, and
				// the policy the browser gives a request of this document's as
				// the navigation's (FRESH_RETURN_ROUTE), told before the frame
				// goes. A request of this document's own realm where a worker
				// controls it (an about:srcdoc document has a policy of its own),
				// else of the routed document it is of (an about:blank one's is
				// that document's). An opaque origin's sends no referrer at all.
				const teller = client.controlled ? client : client.routedClient();
				if (!teller) {
					again();
					return;
				}
				let told: Promise<unknown>;
				try {
					const prefix = scopePrefix(client);
					told = teller.nativeFetch(
						`${fastCanonicalOrigin(prefix) ?? new URL(prefix).origin}${teller.directory}${FRESH_RETURN_ROUTE}`,
						{
							method: 'POST',
							body: routed,
							referrerPolicy: client.sandboxedOpaque
								? 'no-referrer'
								: deferred('sourcePolicy')(navigate.sourceElement),
						},
					);
				} catch (error) {
					told = Promise.resolve();
				}
				told.then(again, again);
			},
			true,
		);
	}
}
