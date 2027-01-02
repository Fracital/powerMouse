import type { BareCompatibleClient } from '@mercuryworkshop/proxy-transports';
import {
	FP_DEFAULT_ON_SURFACES,
	sameSurfaceSet,
	type FpSurface,
} from '../blocker/types';
import GenericCodec from '../Codecs';
import {
	Assets,
	codecType,
	Config,
	parseConfig,
	ParsedConfig,
	type SitesConfig,
	type SyncSeed,
} from '../config';
import type { ScriptFacts } from '../csp';
import { setSourceLoader } from '../functionSource';
import { HelperNames, helperNames } from '../helperNames';
import type {
	HookContext,
	HookErrorInfo,
	HookPhase,
	ResolvedHooks,
} from '../hooks';
import type { PasskeysConfig } from '../passkeys/types';
import { nativeStoreKey } from '../profile';
import { routeHTML } from '../rewriteHTML';
import {
	addRouteScope,
	assetBase,
	coreWasm,
	linkRouteURL,
	openFragment,
	parseRoutedURL,
	proxyOrigins,
	rewriterLibJS,
} from '../routeURL';
import StompURL from '../StompURL';
import {
	ABORT_REQUEST,
	CSP_FACTS,
	INIT_PAGE_MODULES,
	INIT_REMOTE_TRANSPORT,
	INLINE_DOCUMENT,
	OFFLINE_WORKER,
	PAGE_MODULES,
	SRCDOC_CLAIM,
	SRCDOC_VOUCH,
	TRANSPORT_INIT,
	WORKER_BASE,
	WORKER_MODULES,
} from '../transport/messages';
import {
	closePort,
	listenOn,
	messageOf,
	privateChannel,
	startPort,
} from '../transport/ports';
import { fragmentOf } from '../urlShape';
import type { UserAgentIdentity } from '../userAgent';
import { BUILD } from '../version';
import { LINK_SEGMENT } from '../visited';
import { forbidCodecModule } from '../wasm/codec';
import type { OtherCause } from './dom/navigateOther';
import Module from './Module';
import { LazyMap } from './ownCollections';
import { coreModuleAt, rewriteCounts, rewriterLibraryAt } from './rewriter';
import {
	trustedFunction,
	usePageSinks,
	useTrustedTypes,
	type TrustedKind,
} from './trusted';

// the browser's clock, taken when the bundle runs (routedFetch)
const nativeNow =
	typeof Performance === 'function' ? Performance.prototype.now : undefined;
// the browser's microtask queue, taken when the bundle runs (Client: a
// frame's initial about:blank reads its service worker container after)
const nativeQueueMicrotask =
	typeof queueMicrotask === 'function' ? queueMicrotask : undefined;

/**
 * A frame's element and its attributes as the browser has them, taken when
 * the bundle runs (navigationPending). By the time a frame's client checks,
 * the hooks answer for the page: the window's frameElement is null for a
 * frame of another origin than its parent, and the element's src reads back
 * the page's own value, about:blank for a frame the page sent on from its
 * initial about:blank by its location (a fresh context, whose real src is
 * the route: freshContext.ts).
 */
const frameNatives = (() => {
	try {
		const frameElement = Reflect.getOwnPropertyDescriptor(
			globalThis,
			'frameElement',
		)?.get;
		if (!frameElement || typeof Element !== 'function') return null;
		return {
			frameElement,
			getAttribute: Element.prototype.getAttribute,
			hasAttribute: Element.prototype.hasAttribute,
		};
	} catch (error) {
		return null;
	}
})();

/**
 * Whether the frame of `global`, an initial about:blank, has a document to
 * navigate to (a src or srcdoc): Chrome keeps the window for that document
 * (the same origin), and once the about:blank's
 * navigator.serviceWorker was read, the new document's container never has
 * a controller, though the worker answers all its requests (measured,
 * Chrome 157). Its inject would take it for a document no worker controls
 * and send its requests through its parent's realm, judged by the parent's
 * policies and named as the parent's. The frame and its attributes are
 * read as the browser has them (frameNatives).
 */
function navigationPending(global: typeof globalThis): boolean {
	if (!frameNatives) return false;
	try {
		const frame = Reflect.apply(
			frameNatives.frameElement,
			global,
			[],
		) as Element | null;
		if (!frame) return false;
		const src = Reflect.apply(frameNatives.getAttribute, frame, ['src']) as
			string | null;
		return (
			Reflect.apply(frameNatives.hasAttribute, frame, ['srcdoc']) ||
			isNonBlankIframeSrc(src)
		);
	} catch (error) {
		return false;
	}
}

const BLANK_OR_WS_RE = /^\s*(about:blank)?\s*$/;
const DYNAMIC_IMPORT_HINT_RE = /\bimport\s*(?:\(|\/[/*])/;

function isNonBlankIframeSrc(src: string | null): boolean {
	if (!src) return false;
	const len = src.length;
	let s = 0;
	let e = len;
	while (s < e) {
		const c = src.charCodeAt(s);
		if (c > 127) return !BLANK_OR_WS_RE.test(src);
		if (c !== 32 && (c < 9 || c > 13)) break;
		s++;
	}
	while (e > s) {
		const c = src.charCodeAt(e - 1);
		if (c > 127) return !BLANK_OR_WS_RE.test(src);
		if (c !== 32 && (c < 9 || c > 13)) break;
		e--;
	}
	const span = e - s;
	if (span === 0) return false;
	if (span !== 11) return true;
	return !(
		src.charCodeAt(s) === 97 &&
		src.charCodeAt(s + 1) === 98 &&
		src.charCodeAt(s + 2) === 111 &&
		src.charCodeAt(s + 3) === 117 &&
		src.charCodeAt(s + 4) === 116 &&
		src.charCodeAt(s + 5) === 58 &&
		src.charCodeAt(s + 6) === 98 &&
		src.charCodeAt(s + 7) === 108 &&
		src.charCodeAt(s + 8) === 97 &&
		src.charCodeAt(s + 9) === 110 &&
		src.charCodeAt(s + 10) === 107
	);
}

export interface ModuleCtor {
	new (client: any): Module<any>;
}

type PostMessage = (
	this: unknown,
	message: unknown,
	transfer: Transferable[],
) => void;

type CallIn = (method: Function, that: unknown, args: unknown[]) => unknown;
/** an observer's callback (MutationObserver and the like) */
export type RecordsCallback = (records: unknown[], observer: unknown) => void;

/** compiled wasm modules by Assets key, as a context is handed them */
export type HandedModules = Record<string, WebAssembly.Module>;

/** the largest markup an inline document takes (the worker refuses more) */
const INLINE_DOCUMENT_MAX = 4 * 1024 * 1024;

/**
 * `MessageEvent.prototype.data` as the browser made it, taken when the
 * bundle runs, before any script of the page: what a message that carries
 * a wasm module is read with (requestModules)
 */
const messageData = Reflect.getOwnPropertyDescriptor(
	MessageEvent.prototype,
	'data',
)?.get;

/**
 * A field of a message's data, read with nothing a page can have replaced
 * by the time the message arrives (`MessageEvent.prototype.data`): what
 * the message really carries
 */
export function messageField(event: Event, key: string): unknown {
	const data: unknown = messageData
		? Reflect.apply(messageData, event, [])
		: undefined;
	return typeof data === 'object' && data !== null
		? Reflect.getOwnPropertyDescriptor(data, key)?.value
		: undefined;
}

/**
 * The compiled modules a message carries under `key`, or null when it
 * carries none. Read with nothing a page can have replaced (messageField,
 * no `Object.keys`, no array iterator): a module of the page's own
 * choosing would be the rewriter of everything the context evaluates.
 */
export function readModules(event: Event, key: string): HandedModules | null {
	const modules = messageField(event, key);
	if (typeof modules !== 'object' || modules === null) return null;
	const read: HandedModules = { __proto__: null } as unknown as HandedModules;
	const names = Reflect.ownKeys(modules);
	for (let i = 0; i < names.length; i++) {
		const name = names[i];
		if (typeof name === 'string')
			read[name] = Reflect.getOwnPropertyDescriptor(modules, name)
				?.value as WebAssembly.Module;
	}
	return read;
}

/**
 * A document's URL without the fragment directive (`#x:~:text=word`): the
 * browser takes it out of the URL it navigates to before any script reads
 * the URL, and one that arrives sealed in a route is taken out here
 */
function withoutDirective(url: URL): URL {
	const href = url.href;
	const at = href.indexOf('#');
	if (at === -1) return url;
	const directive = href.indexOf(':~:', at);
	if (directive === -1) return url;
	const kept = new URL(href);
	// nothing before the directive: no fragment at all
	kept.hash = directive === at + 1 ? '' : href.slice(at, directive);
	return kept;
}

/** what `Client.location` decoded, and from what (`#readLocation`) */
interface LocationMemo {
	native: string;
	named: string | undefined;
	directory: string;
	codec: GenericCodec;
	href: string;
	prefix: string;
}

export default class Client {
	modules: Map<ModuleCtor, Module<any>>;
	global: typeof globalThis;
	codec: GenericCodec;
	/** this controller's address, what every route of this context starts with (config.directory) */
	directory: string;
	/** the scope the bundles are served from (config.scope) */
	scope: string;
	/** the profile whose stores this context's are (config.profile, src/profile.ts) */
	profile: string;
	/** the host handles window.open / target=_blank (config.openTab) */
	openTab: boolean;
	/** a synchronous request completes: the transport runs in the transport worker (config.workerTransport) */
	workerTransport: boolean;
	/** set while the markup the page writes is rewritten (WriteStream) */
	writing = false;
	/** the service worker's build id, from the shell */
	build?: string;
	/** unparseable scripts fail instead of running raw when false (config.allowInvalidJs) */
	allowInvalidJs: boolean;
	/** the window membrane is on (config.membrane, on unless false) */
	membrane: boolean;
	/** the host has STomp's passkey provider for proxied sites (config.passkeys, docs/passkeys.md) */
	passkeys?: PasskeysConfig;
	/** pages get emulated service workers (config.serviceWorkers, on unless false) */
	serviceWorkers: boolean;
	/** the wasm rewriters answer where this realm holds them (config.rewriter) */
	wasmRewriter: boolean;
	/** false under a policy that may refuse a module: what this client creates under it compiles none either (config.codecModule) */
	codecModule: boolean;
	/** the host's served file names (config.assets) */
	assets?: Assets;
	/** the built-in blocker is on (config.adblock): a document's inject applies the cosmetic rules it is handed */
	blocking: boolean;
	/** per-session hex key for DOM identifier and CSS selector obfuscation (config.obfuscateDom) */
	obfuscateDom?: string;
	/** global host-bridge function name exposed in proxied frames (config.frameBridge) */
	frameBridge?: string;
	/** the host's page is cross-origin isolated (config.isolated; src/isolation.ts) */
	hostIsolated: boolean;
	/**
	 * the fingerprint surfaces STomp protects for this document (config.fingerprintOn):
	 * the FingerprintModule installs a hook for each. Absent in the config means
	 * the default set, `performanceMemory` alone. Read via emulatesFingerprint.
	 */
	fingerprintOn: FpSurface[];
	/**
	 * the per-session farbling seed (config.fingerprintSeed), present only when a
	 * seeded surface is active; 0 when none is. Mixed with the document's eTLD+1
	 * by the FingerprintModule.
	 */
	fingerprintSeed: number;
	/** whether the browser lets the worker answer a page's synchronous request (config.syncAnswers) */
	syncAnswers?: boolean;
	/** a waiting page stops the worker (config.syncFrozen) */
	syncFrozen: boolean;
	/** this realm's routes are file:// ones (config.fileRoutes) */
	fileRoutes: boolean;
	/** a frame on its call page reads about:srcdoc (config.srcdocCalls) */
	srcdocCalls: boolean;
	/** what this document reads synchronously, where syncFrozen is (config.syncSeed): never handed on */
	syncSeed?: SyncSeed;
	applied: boolean;
	/**
	 * @internal the host's hook runs (runHook): a listener it adds is the
	 * host's, never counted as the page's (src/inject/uploadListeners.ts)
	 */
	hookRuns = false;
	/**
	 * @internal called after a response reached this context (fetch, XHR),
	 * with the hosts it changed the jar for: caches that depend on the jar
	 * drop
	 */
	readonly responseListeners = new Set<(jarHosts: readonly string[]) => void>();
	/**
	 * @internal Globals of this realm that a module holds behind an accessor
	 * until the page first reads them (CanvasTaint's WebGL interfaces): each
	 * name's function makes it the plain data property it natively is. The
	 * Reflection module calls it before any reflective question about the
	 * name on the window, so a page never sees the accessor.
	 */
	readonly lazyGlobals = new Map<string, () => void>();
	/**
	 * @internal Globals a module deleted and defined again (lazyGlobals), by
	 * the key they came after: the Reflection module lists the window's keys
	 * with each back in its native place
	 */
	readonly globalKeyAfter = new Map<string, PropertyKey>();
	/** @internal how often document.cookie went to the jar (cookie-cache suite) */
	cookieReads = 0;
	isDOM: boolean;
	isWorker: boolean;
	/** the document's policy upgrades insecure requests (its shell says so; src/mixedContent.ts) */
	upgradeInsecureRequests = false;
	/**
	 * The document's real permissions policy blocks a synchronous XMLHttpRequest
	 * (its shell says so; src/server/clientHints.ts syncXHRBlocked). The served
	 * Permissions-Policy no longer disables `sync-xhr` (STomp's own inject makes
	 * one), so the guest's synchronous requests are refused here instead
	 * (src/inject/dom/modules/XMLHttpRequest.ts).
	 */
	syncXHRBlocked = false;
	/**
	 * What the document is by its own headers, when the host's page is
	 * cross-origin isolated (its shell says so; src/isolation.ts
	 * isolationFacts): null for a document no response made
	 */
	get isolation(): string | null {
		return this.#isolation;
	}
	set isolation(facts: string | null) {
		this.#isolation = facts;
		this.hideSharedArrayBuffer();
	}
	#isolation: string | null = null;
	/** see the document client's */
	hideSharedArrayBuffer() {}
	#bare?: BareCompatibleClient;
	/** set by the Context module: maps the real `top` to the proxied world's top */
	resolveTop?: (value: unknown, container?: unknown) => unknown;
	/** set by the Context module: a window of another proxied origin, read through the access API (`frames[i]`, `window[name]`), becomes its restricted stand-in */
	restrictForeign?: (value: unknown, container?: unknown) => unknown;
	/**
	 * @internal set by the Context module: the frame's window as this realm
	 * has it, for a window this realm held whose frame got a fresh browsing
	 * context since (src/inject/dom/freshContext.ts); undefined for any other
	 */
	liveWindow?: (target: unknown) => unknown;
	/** set by the Reflection module: `key` is a helper name, which the page never finds on `target` */
	hidesName?: (target: unknown, key: unknown) => boolean;
	/**
	 * @internal set by the Sandbox module: what a read of another window's
	 * location (`real`, its stand-in `standIn`, read off `container`) gives
	 * this document, whose navigation of that window is its own
	 * (navigateWindow). `standIn` is `real` for a window of this real origin
	 * that runs nothing of ours yet (unclaimedWindow): its own Location,
	 * gated all the same
	 */
	gateLocation?: (
		real: unknown,
		standIn: unknown,
		container?: unknown,
	) => unknown;
	/**
	 * @internal set by the Context module: whether `target` is a window of
	 * this real origin that runs nothing of ours yet (its document has
	 * committed and its shell's bundle has not run, or nothing injected its
	 * about:blank), and is not this document's
	 */
	unclaimedWindow?: (target: unknown) => boolean;
	/**
	 * @internal set by the Context module: this document navigates another
	 * proxied window `target` to `value` (its location set, or `member`
	 * called), as Chrome would let it or refuse it, from that window's realm
	 * with this document as the navigation's initiator. False when `target`
	 * is no window of the proxied world (the caller does what it did).
	 * `cause`: the page's link or form that started it (OtherCause), a
	 * form's submitted by that window in place of the location's
	 */
	navigateWindow?: (
		target: unknown,
		value: unknown,
		member: 'href' | 'assign' | 'replace',
		cause?: OtherCause,
	) => boolean;
	/**
	 * @internal set by the WebRTC library once this document makes encoded
	 * frames (src/inject/encodedFrames.ts `window`): a window message's
	 * data as it is posted, when it carries some
	 */
	encodedFrames?: {
		window(
			data: unknown,
			transfer: unknown[],
			same: boolean,
		): { data: unknown; transfer: unknown[] } | 'error' | null;
	};
	/** @internal set by the WebRTC module: this document's encoded frames, made now (a message that carries some is coming) */
	loadEncodedFrames?: () => void;
	/** @internal this context's native window.postMessage, taken before the Context module wraps it: another context posting here calls it from its own realm */
	nativePostMessage?: PostMessage;
	/** @internal the Context module's wrapper over window.postMessage: a page that replaced it is called as written */
	hookedPostMessage?: unknown;
	/** @internal set by the Context module: post `args` to a STomp window from this realm, so this context is the incumbent (source and origin are its own) */
	postToWindow?: (target: object, args: unknown[]) => unknown;
	/**
	 * @internal set by the Context module: the function a read of
	 * `target.postMessage` hands this realm's code, for a STomp window of
	 * another realm whose postMessage is still the hook (undefined for
	 * anything else: the read stands as written). It is a function of this
	 * realm, so a message posted through it, however it is called later
	 * (detached, bound, handed to a timer), names this context as its
	 * source, as the browser names the realm of the code that calls
	 * postMessage. The access helpers hand it out.
	 */
	postMessageOf?: (target: unknown) => unknown;
	/**
	 * @internal set by the DOM content hooks: `assign` writes the node
	 * `value` into `target` by an index (`select[0] = option`,
	 * `select.options[0] = option`), which the indexed setter of a select
	 * or of its options turns into an insertion no hook sees; the node lands
	 * through the insertion hooks first, as `select.add` does. Anything else
	 * is `assign` alone.
	 */
	landIndexed?: (
		target: object,
		value: object,
		assign: () => unknown,
	) => unknown;
	/**
	 * @internal set by the Context module: for a `with (target)` whose body
	 * names postMessage, the scope that answers the name with
	 * `postMessageOf(target)` (undefined when that is: the head alone
	 * stands)
	 */
	postScope?: (target: unknown) => object | undefined;
	/**
	 * This realm's access API (src/inject/modules/Access.ts), for the inject's
	 * own use and for another realm's API to find: the global of its name is
	 * the page's to write, so nothing of the inject's reads it
	 */
	accessApi?: unknown;
	/**
	 * Whether a value is a window, by the browser's own `window` getter: no
	 * property of the value is read, so a Proxy of the page's sees nothing
	 * (and cannot pass for one). Set by the access module.
	 */
	isWindowObject?: (value: unknown) => boolean;
	readonly #callIn: CallIn;
	readonly #ownCallback: (callback: () => void) => () => void;
	/**
	 * Call `method` as this client's window would: through a function of that
	 * window's own realm, so the browser takes the window for the incumbent
	 * (a message's source, a navigation's initiator). This client's code may
	 * be another realm's: a parent's bundle injects an iframe's initial
	 * about:blank, and the client stays on the window when the frame
	 * navigates to a document of the same origin (the browser keeps the
	 * Window). Plain `Reflect.apply` for a window without a Function
	 * constructor of its own
	 */
	callIn(method: Function, that: unknown, args: unknown[]): unknown {
		return this.#callIn(method, that, args);
	}
	/**
	 * `callback` behind a function of this client's window's realm, for a
	 * timer: the browser runs a timer's callback in the realm that made it
	 */
	ownCallback(callback: () => void): () => void {
		return this.#ownCallback(callback);
	}
	readonly #ownRecords: ((callback: RecordsCallback) => RecordsCallback) | null;
	/**
	 * `callback` behind a function of this client's window's realm (the one
	 * it had when the client was made) that hands it an observer's records
	 * and the observer, or null where the window cannot make one and this
	 * bundle is another realm's. The browser makes the records in the realm
	 * of the callback it calls, and a node read through them that has no
	 * wrapper yet gets one of that realm, with that realm's prototypes,
	 * which none of the window's hooks are on (dom/Client.ts #watchParsed).
	 * A window whose document has a realm of its own since (a new window's
	 * page after its initial about:blank) still gets records of the old
	 * one, which their reader checks for
	 */
	ownRecords(callback: RecordsCallback): RecordsCallback | null {
		return this.#ownRecords ? this.#ownRecords(callback) : null;
	}
	readonly #ownImport?: (url: string) => Promise<unknown>;
	/**
	 * `import(url)` from this client's window's own realm, or null where the
	 * bundle's own `import()` is that realm's (the client is its window's own,
	 * or the window cannot make code). The browser loads and evaluates a
	 * module in the realm of the code that imports it: a client another
	 * realm's bundle made (a parent's, for an iframe's initial about:blank
	 * the frame then navigates from) would run the frame's modules in the
	 * parent's window and hand the frame the parent's promise
	 */
	importIn(url: string): Promise<unknown> | null {
		return this.#ownImport ? this.#ownImport(url) : null;
	}
	/**
	 * Whether this context's requests go from an opaque origin (a document
	 * the page sandboxed without allow-same-origin): the request modules tell
	 * the worker (OPAQUE_HEADER), which then judges them as the browser
	 * judges an opaque origin's
	 */
	get opaqueRequests(): boolean {
		return false;
	}
	/** @internal set by the ResourceTiming module: whether the page's resource timing has no entry for the load `entry` is of */
	unreportedEntry?: (entry: object) => boolean;
	/** @internal set by the EntryTiming module: whether the page sees `entry`, an entry that is not a load's, made ready for it first */
	admitEntry?: (entry: object) => boolean;
	/** @internal just call stomp (dom/calledHooks.ts): the page's name for an entry named `name` (the call page's navigation entry), else undefined */
	calledName?: (name: string) => string | undefined;
	/** @internal just call stomp (dom/calledFrames.ts): whether `receiver` is a frame's call page, which no message of the page's may reach (its call is the host's) */
	callPageWindow?: (receiver: unknown) => boolean;
	/** @internal set by the Context module: post `args` to the window behind a restricted stand-in this context holds, from this realm; false when `target` is not one */
	postToRestricted?: (target: unknown, args: unknown[]) => boolean;
	/** @internal set by the Context module: the window behind a restricted stand-in this context took, else undefined */
	standInWindow?: (value: unknown) => object | undefined;
	/**
	 * @internal set by the Context module: this context's own `location` or
	 * `postMessage` of the window behind `container`, a restricted stand-in
	 * it took, which act as this context whoever else holds the stand-in;
	 * undefined for anything else
	 */
	standInMember?: (
		container: unknown,
		key: 'location' | 'postMessage',
	) => unknown;
	// pristine copies taken before modules hook them: the Navigator module
	// removes navigator.serviceWorker from proxied pages
	#serviceWorkerContainer?: ServiceWorkerContainer;
	/**
	 * In another realm's frame on its initial about:blank: that document, and
	 * the window's own fetch and container getters, taken before anything
	 * hooked them. A first navigation within one origin keeps the window
	 * (every proxied document is of the proxy's), and with it the hooks this
	 * client put on it: the next document's requests reach this client
	 * (#ownFetch). `waiting`: what is to listen on its container until it is
	 * read, at the end of the turn that injected it, and never when the
	 * frame then has a document to navigate to (navigationPending).
	 */
	#blank?: {
		document: Document;
		fetch: typeof fetch;
		container: () => ServiceWorkerContainer | undefined;
		controller: (this: ServiceWorkerContainer) => ServiceWorker | null;
		waiting?: ((container: ServiceWorkerContainer) => void)[];
	};
	/**
	 * Made by another realm's bundle for a window that shows a document of
	 * its own (not its initial about:blank): the window's fetch, taken before
	 * anything hooked it. A page that reads a frame's window after the
	 * frame's document committed and before that document's shell ran has
	 * its bundle inject it (IFrame, Context), and the shell then keeps this
	 * client: this bundle's fetch would make the document's requests in the
	 * realm of the page that read it, judged as that page's (#ownFetch).
	 */
	#windowFetch?: typeof fetch;
	#portPostMessage?: PostMessage;
	#serviceWorkerPostMessage?: PostMessage;
	/** offline.html's port to its emulated service worker (OFFLINE_WORKER), where no worker controls this document */
	#offlineWorker: MessagePort | null = null;
	#workerPostMessage?: PostMessage;
	/**
	 * The location of the context (or page)
	 * Will always return a URL that can be used to resolve urls
	 */
	get url(): StompURL {
		return this.location;
	}
	/** what a URL this context's code writes resolves against (a document's base URL; a worker's own URL) */
	get baseURL(): StompURL {
		return this.url;
	}
	/** `baseURL.toString()` without a copy */
	get baseHref(): string {
		return this.baseURL.toString();
	}
	/**
	 * `input` against `base` as the browser parses the URL of an element, an
	 * XMLHttpRequest, a beacon, an EventSource, a worker or a navigation: a
	 * document's query in the document's encoding (DocumentClient), a
	 * worker's in UTF-8, as `new URL` does
	 */
	encodingParse(input: string, base?: string, _owner?: Node): URL {
		return new URL(input, base);
	}
	/**
	 * @internal set by the Unroute module: the URL of the external script or
	 * module whose code called into the inject, null for any other caller (a
	 * script of the markup, code made from a string, none to be found)
	 */
	callerScript?: () => string | null;
	/**
	 * What `import()` in code the page makes with eval or Function resolves
	 * against: natively the base URL of the active script, which for an
	 * external script or a module is its own URL, and for a script of the
	 * markup the document's base URL. Asked only of code that may import (the
	 * caller is found on a stack). Chrome resolves a timer's string against
	 * the document's base URL whichever script set the timer, and so does
	 * the Timers module.
	 */
	codeBaseURL(code: string): StompURL {
		if (
			code.length < 7 ||
			code.indexOf('import') === -1 ||
			!DYNAMIC_IMPORT_HINT_RE.test(code)
		)
			return this.baseURL;
		const script = this.callerScript?.();
		if (!script || script.indexOf(':') === -1) return this.baseURL;
		try {
			return new StompURL(new URL(script), this.url);
		} catch (error) {
			return this.baseURL;
		}
	}
	/**
	 * The location of the context
	 * May not match the context URL
	 */
	get location(): StompURL {
		const memo = this.#readLocation();
		return new StompURL(memo.href, this.codec, memo.prefix);
	}
	/**
	 * The blob: URL, as the page has it, of each inline document this realm
	 * registered for a blob: document (ObjectURL), by its inline token
	 */
	inlineBlobs?: Map<string, string>;
	/**
	 * `location.toString()` without a copy: what every read of the page's
	 * `location.href`, `location.pathname` and `document.URL` starts from
	 */
	get locationHref(): string {
		return this.#readLocation().href;
	}
	/**
	 * The location is a function of the address the browser has, the name the
	 * shell gave the page and the controller's address, so it is decoded again
	 * only when one of them changed. Decoding it on every read was 5 us per
	 * `location.href` (20,000 reads took 100 ms, 5 natively).
	 */
	#locationMemo?: LocationMemo;
	#readLocation(): LocationMemo {
		const named = this.namedBase;
		const native = this.global.location.href;
		const memo = this.#locationMemo;
		if (
			memo &&
			memo.native === native &&
			memo.named === named &&
			memo.directory === this.directory &&
			memo.codec === this.codec
		)
			return memo;
		const url = this.#decodeLocation();
		return (this.#locationMemo = {
			native,
			named,
			directory: this.directory,
			codec: this.codec,
			href: url.url.href,
			prefix: url.directory,
		});
	}
	/**
	 * The page URL of the dialed document whose call page `href` is (a child or
	 * popup whose document a dialed document opened takes that call page's
	 * address as its own URL, outside this controller's directory), or
	 * undefined
	 */
	protected calledBase(_href: string): string | undefined {
		return undefined;
	}
	#decodeLocation(): StompURL {
		// this client's own window, not the bundle's: a popup or frame the
		// opener injected (about:blank) runs the opener's bundle
		const location = this.global.location;
		const prefix = `${this.originOf(location)}${this.directory}`;
		// a document the page made, an inline document the worker served, or a
		// document opened by a dialed document: its URL is named (with the live
		// fragment)
		const protocol = location.protocol;
		const named =
			this.namedBase ??
			(this.isDOM &&
			(protocol === 'https:' || protocol === 'http:' || protocol === 'file:') &&
			!location.href.startsWith(prefix)
				? this.calledBase(location.href)
				: undefined);
		if (typeof named === 'string' && this.isDOM) {
			const url = new URL(named);
			// an empty fragment too, which `location.hash` reads as ''
			const hash = fragmentOf(location.href);
			if (hash) url.hash = `#${openFragment(this.codec, hash.slice(1))}`;
			return new StompURL(withoutDirective(url), this.codec, prefix);
		}
		// offline.html's worker of a route runs from a blob: URL of its
		// host's, which names the route instead (demo/offline/host.mjs
		// pageWorkers): the browser loads no file:// route
		if (
			!this.isDOM &&
			this.fileRoutes &&
			typeof named === 'string' &&
			named.startsWith('file:')
		)
			return parseRoutedURL(named, this.codec, prefix).url;
		if (protocol === 'https:' || protocol === 'http:' || protocol === 'file:') {
			// a link's route (src/visited.ts) is this document's address only
			// while its history entry is being made (the History module): the
			// page reads the URL it stands for
			const link = `${this.originOf(location)}${this.scope}${LINK_SEGMENT}/`;
			if (location.href.startsWith(link)) {
				const url = linkRouteURL(location.href.slice(link.length), this.codec);
				if (url)
					return new StompURL(
						this.isDOM ? withoutDirective(url) : url,
						this.codec,
						prefix,
					);
			}
			const parsed = parseRoutedURL(
				location.toString(),
				this.codec,
				prefix,
			).url;
			if (this.isDOM) parsed.url = withoutDirective(parsed.url);
			return parsed;
		} else {
			// a worker started from a blob: URL belongs to the page that made it
			const base = this.namedBase;
			let own = location.toString();
			// an about:blank or about:srcdoc document's fragment is sealed in
			// its address like a routed document's (the Fragment module): the
			// page reads it as written
			if (this.isDOM) {
				const hash = fragmentOf(own);
				if (hash.length > 1)
					own = `${own.slice(0, -hash.length)}#${openFragment(this.codec, hash.slice(1))}`;
			}
			return new StompURL(
				typeof base === 'string' ? base : own,
				this.codec,
				prefix,
			);
		}
	}
	/**
	 * The configured user agent, as given. NavigatorIdentity parses it
	 * into userAgentIdentity before any page script: a deferred part of a
	 * document, the worker bundle's own module, so the tables stay out of
	 * a frame that has no identity.
	 */
	readonly configuredUserAgent: string | null;
	/** the parsed identity, set by NavigatorIdentity before any page script */
	userAgentIdentity: UserAgentIdentity | null = null;
	/** the helper names this deployment uses (src/helperNames.ts) */
	readonly names: HelperNames;
	/** the host set its own helper names: pass them on to every shell this client writes */
	readonly #customNames: boolean;
	/** the host's hooks, as text (config.hooks) */
	readonly hooks?: ResolvedHooks;
	/** the site pool: this document's origin is one of its slots (Config.sites) */
	readonly sites: SitesConfig | null;
	/** the realm's Function before the Function module wraps it: a hook is host code, not rewritten */
	readonly #nativeFunction: FunctionConstructor;
	/**
	 * What the document's (or worker's) policy says of scripts, as its
	 * shell named it (src/csp.ts ScriptFacts): where code made from a
	 * string is refused, the inject makes none of its own (the browser would
	 * report each attempt to the page)
	 */
	get scriptFacts(): ScriptFacts {
		return this.#scriptFacts;
	}
	set scriptFacts(facts: ScriptFacts) {
		this.#scriptFacts = facts;
		// its writes into Trusted Types sinks carry trusted values (trusted.ts);
		// never set in stage 2, so STomp's own policy stays dormant
		if (facts.tt) useTrustedTypes(facts.tt, facts.policy);
		// the page's require-trusted-types-for is enforced against the page's own
		// attribute sinks (trustedSink), without STomp's own policy
		usePageSinks(facts.rtt !== undefined);
		if (facts.ttActive && this.untrusted) {
			const install = this.untrusted;
			this.untrusted = undefined;
			install();
		}
	}
	#scriptFacts!: ScriptFacts;
	/**
	 * What installs once the page's policy has a Trusted Types directive,
	 * set by the modules that found none: a meta of a head still coming
	 * when the shell went out turns it on later (DocumentClient.loadHTMLStream)
	 */
	untrusted?: () => void;
	/** set by the TrustedTypes module: the page's value at a sink, as Chrome judges it (trustedValue) */
	trustedCheck?: (
		value: unknown,
		type: TrustedKind,
		sink: string,
		refuse: () => unknown,
		convert: (value: unknown) => string,
		/** the write is a setAttribute call, so a refusal names setAttribute, not the property */
		attribute?: boolean,
	) => string | null;
	/**
	 * What the page's sink named `sink` (Chrome's name: `Element
	 * innerHTML`) takes of `value`, under the page's Trusted Types: the
	 * string to go on with, or null where it is refused, after `refuse`
	 * (the native sink, handed the page's value) threw or reported as
	 * natively. `convert` makes the string of a value that is not trusted.
	 */
	trustedValue(
		value: unknown,
		type: TrustedKind,
		sink: string,
		refuse: () => unknown,
		convert: (value: unknown) => string = String,
		attribute = false,
	): string | null {
		return this.trustedCheck
			? this.trustedCheck(value, type, sink, refuse, convert, attribute)
			: convert(value);
	}
	/** set by the TrustedTypes module: the page's default policy's createScript, if any */
	defaultScript?: () => unknown;
	/** set by the TrustedTypes module: a script text of the inject's own the page's default policy is not asked of */
	trustedApprove?: (value: string) => void;
	/** how a policy of this context requires Trusted Types of its sinks (src/csp.ts trustedTypesRequired) */
	trustedTypesRequired(): 'enforce' | 'report' | null {
		return this.#scriptFacts.rtt ?? null;
	}
	/** report a sink's refusal of `value` that only a report-only policy makes (documents dispatch it) */
	reportTrustedTypes(_sink: string, _value: string) {}
	/** a sink's refusal an enforced require-trusted-types-for makes: a trusted violation (documents dispatch it) */
	reportTrustedSink(_sink: string, _value: string) {}
	/** a createPolicy the page's trusted-types directive refuses (documents dispatch it) */
	reportTrustedPolicy(_policy: unknown, _name: string) {}
	/** how the page's trusted-types directive refuses a createPolicy of `name` (documents decide) */
	refusedTrustedPolicy(
		_name: string,
		_made: ReadonlySet<string>,
	): { policy: unknown; message: string }[] {
		return [];
	}
	/** the exact error Chrome throws at a refused Trusted Types `sink` (documents build it) */
	trustedTypeError(
		_sink: string,
		_type: string,
		_tail: string,
		_attribute: boolean,
	): Error {
		return new Error('Trusted Types');
	}
	/**
	 * How the page's own script-src refuses code made from a string (eval, the
	 * Function constructor, a string timer, WebAssembly compilation), as Chrome
	 * does: null where it runs, or an object whose `error` is the error to
	 * throw (an EvalError/CompileError; null for a string timer, which runs
	 * nothing and throws nothing). Fires the violations itself (the browser
	 * never gets the page's script-src, src/csp.ts). Overridden by the document
	 * client; the base never enforces. `sample` is the page's own code (for
	 * 'report-sample').
	 */
	codeEval(
		_kind: 'eval' | 'Function' | 'timer' | 'wasm-compile' | 'wasm-module',
		_sample: string,
	): { error: Error | null } | null {
		return null;
	}
	/**
	 * Whether the page's policy refuses a handler or a javascript: URL's
	 * code as it runs (the access API's `csp`, which the rewrite of each
	 * calls first; `statements`: a javascript: URL of statements, which a
	 * refusal throws out of). Overridden by the document client; the base
	 * never enforces.
	 */
	codeRuns(_that: unknown, _code: string, _statements?: 1): boolean {
		return false;
	}
	/**
	 * The URL the shell of a document the page made (a blob:, data: or
	 * inline document, an <object>'s) or the bootstrap of a blob: worker
	 * named for this context: what the context's own URL reads as. The
	 * shell leaves it on the global under a fixed name before the bundle
	 * loads; it is taken off it here, before any page code runs, and kept.
	 * It was read from the global every time, where a page listed it
	 * (`$stomp$workerBase` in Object.keys(window)) and could write it: a
	 * page that assigned another site's URL to it read as that site from
	 * then on, to its own code and to the storage and cookies the inject
	 * keeps by origin.
	 */
	#namedBase: string | undefined;
	/** the document #namedBase was taken in (none in a worker) */
	#namedIn: unknown;
	get namedBase(): string | undefined {
		return this.#namedBase;
	}
	/**
	 * Takes what the shell named for the document that is loading now (a
	 * window this client already hooked, showing a new document), or
	 * nothing where its shell named none. A client made in that document
	 * while its shell waited for the bundle took the name already: the page
	 * that made the document read it then (an <object>'s contentDocument,
	 * polled), and its parent's bundle injected the window. The shell's own
	 * call then finds none, and the name stays: it was cleared, and the
	 * document read as its blob: address, to the page and to its own
	 * script, whose location had no query (sop-escapes csp/an object
	 * document, under load, when the bundle came late).
	 */
	/**
	 * The origin this realm's routes are made on: its location's. In
	 * offline.html (config.fileRoutes) a document is an about:srcdoc frame
	 * and a worker a blob: one of a file: page, whose origin reads "null"
	 * where the routes the worker serves are file:// ones (Firefox also
	 * reads a file: URL's origin as "null")
	 */
	originOf(location: { origin: string }): string {
		const origin = location.origin;
		return origin === 'null' && this.fileRoutes ? 'file://' : origin;
	}
	/** @internal just call stomp: the document's URL is `href` now (an entry of its session history, src/inject/dom/modules/Called.ts) */
	rename(href: string) {
		this.#namedBase = href;
	}
	takeNamedBase(global: object = this.global) {
		const own = Reflect.getOwnPropertyDescriptor(global, WORKER_BASE);
		Reflect.deleteProperty(global, WORKER_BASE);
		let document: unknown;
		try {
			const get = Reflect.getOwnPropertyDescriptor(global, 'document')?.get;
			document = get && Reflect.apply(get, global, []);
		} catch (error) {
			// no document to tell
		}
		if (own === undefined && document && document === this.#namedIn) return;
		this.#namedBase = typeof own?.value === 'string' ? own.value : undefined;
		this.#namedIn = document;
	}
	constructor(init: ParsedConfig, global: typeof globalThis) {
		this.takeNamedBase(global);
		const offline = Reflect.getOwnPropertyDescriptor(global, OFFLINE_WORKER);
		Reflect.deleteProperty(global, OFFLINE_WORKER);
		if (offline?.value instanceof global.MessagePort)
			this.#offlineWorker = offline.value;
		this.names = helperNames(init);
		this.#customNames = !!(init as { names?: unknown }).names;
		this.hooks = init.hooks;
		// (read apart: code a frame runs costs it its compiled form, and most
		// run without the pool)
		// Config.sites as the shell gave it, checked (null for none)
		const sites: Partial<SitesConfig> | undefined = init.sites;
		this.sites =
			typeof sites?.hub === 'string' && typeof sites.token === 'string'
				? {
						hub: sites.hub,
						token: sites.token,
						origins: Array.isArray(sites.origins)
							? (() => {
									const raw = sites.origins;
									const len = raw.length;
									for (let i = 0; i < len; i++) {
										if (typeof raw[i] !== 'string') {
											const out = raw.slice(0, i) as string[];
											for (let j = i + 1; j < len; j++) {
												if (typeof raw[j] === 'string') out.push(raw[j]);
											}
											return out;
										}
									}
									return raw;
								})()
							: [],
					}
				: null;
		this.#nativeFunction = global.Function;
		const facts = Reflect.getOwnPropertyDescriptor(global, CSP_FACTS)?.value as
			ScriptFacts | undefined;
		Reflect.deleteProperty(global, CSP_FACTS);
		let docFacts: ScriptFacts;
		if (typeof facts === 'object' && facts !== null) {
			docFacts = {
				nonce: facts.nonce,
				evaluates: facts.evaluates !== false,
				code: facts.code,
				tt: facts.tt,
				ttActive: facts.ttActive,
				rtt: facts.rtt,
				policy: facts.policy,
			};
			if (
				Array.isArray(facts.coop) &&
				facts.coop.length === 2 &&
				facts.coop.every((part) => typeof part === 'string')
			)
				docFacts.coop = [facts.coop[0], facts.coop[1]];
			if (facts.dip === true) docFacts.dip = true;
			// (as the worker gave them: checked when first read, framed)
			if (facts.framed) docFacts.framed = facts.framed;
		} else {
			docFacts = { evaluates: true };
		}
		this.scriptFacts = docFacts;
		// built now, before any page script runs, from the window's own
		// Function, over the bundle's snapshot of Reflect.apply: a page that
		// later replaces Reflect.apply or Function never sees the method, the
		// target or the arguments (the native postMessage, a route)
		// Their code has no URL of its own, and their frames are under the
		// page's (the timer that writes the page's markup runs every script
		// in it): named under the proxy's scope, the stack cleaner drops them
		// as it drops the bundle's (Unroute)
		const realmOrigin = global.location?.origin;
		const sourceURL =
			realmOrigin && realmOrigin !== 'null'
				? `\n//# sourceURL=${realmOrigin}${init.scope || init.directory}`
				: '';
		try {
			if (!this.scriptFacts.evaluates) throw new Error('no eval');
			// (where Trusted Types are in use, eval makes them: trusted.ts)
			const made = (parameters: string[], body: string) =>
				trustedFunction(global, parameters, body) ??
				new this.#nativeFunction(...parameters, body);
			this.#callIn = made(
				['apply'],
				`return function (method, that, args) { return apply(method, that, args); };${sourceURL}`,
			)(Reflect.apply) as CallIn;
			this.#ownCallback = made(
				[],
				`return function (callback) { return function () { callback(); }; };${sourceURL}`,
			)() as (callback: () => void) => () => void;
			this.#ownRecords = made(
				[],
				`return function (callback) { return function (records, observer) { callback(records, observer); }; };${sourceURL}`,
			)() as (callback: RecordsCallback) => RecordsCallback;
			if (global !== globalThis)
				this.#ownImport = made(['url'], `return import(url);${sourceURL}`) as (
					url: string,
				) => Promise<unknown>;
		} catch (error) {
			this.#callIn = (method, that, args) => Reflect.apply(method, that, args);
			this.#ownCallback = (callback) => () => callback();
			this.#ownRecords =
				global === globalThis ? (callback: RecordsCallback) => callback : null;
		}
		this.global = global;
		this.applied = false;
		this.modules = new Map();
		this.codec = init.codec;
		this.configuredUserAgent = init.userAgent ?? null;
		this.directory = init.directory;
		this.scope = init.scope || init.directory;
		this.profile = init.profile ?? '';
		// the realm's own origin is the proxy's (native at this point): a URL
		// under its scope is already a route (routeURL unwraps it)
		const origin = global.location?.origin;
		if (origin && origin !== 'null') addRouteScope(origin, this.scope);
		// the site pool: the hub's and every slot's origin are the proxy's too
		if (init.sites || init.slotOrigins)
			for (const other of proxyOrigins(init)) addRouteScope(other, this.scope);
		this.openTab = !!init.openTab;
		this.workerTransport = !!init.workerTransport;
		this.build = init.build;
		this.allowInvalidJs = init.allowInvalidJs !== false;
		this.membrane = init.membrane !== false;
		this.passkeys = init.passkeys;
		this.serviceWorkers = init.serviceWorkers !== false;
		this.wasmRewriter = init.rewriter === 'wasm';
		this.codecModule = init.codecModule !== false;
		this.assets = init.assets;
		// where a rewrite of this realm finds the light rewriter library the
		// bundle does not carry, and the wasm core module for a cold rewrite
		// before the controller's compiled one has arrived (rewriter.ts):
		// both beside the bundle itself
		rewriterLibraryAt(() => rewriterLibJS(this.url, this.config));
		coreModuleAt(() => coreWasm(this.url, this.config));
		// Dedicated/Shared workers have no SyncModule, and synchronous XHR in a
		// worker goes through the service worker directly (documents override this
		// loader in SyncModule.apply()).
		const NativeXHR = global.XMLHttpRequest;
		if (
			!init.syncFrozen &&
			typeof NativeXHR === 'function' &&
			typeof (global as { document?: unknown }).document === 'undefined'
		) {
			const open = NativeXHR.prototype.open;
			const send = NativeXHR.prototype.send;
			const statusOf = Reflect.getOwnPropertyDescriptor(
				NativeXHR.prototype,
				'status',
			)?.get;
			const textOf = Reflect.getOwnPropertyDescriptor(
				NativeXHR.prototype,
				'responseText',
			)?.get;
			if (statusOf && textOf) {
				setSourceLoader((key, start, end) => {
					try {
						const xhr = new NativeXHR();
						Reflect.apply(open, xhr, [
							'GET',
							`${assetBase(this.url, this.config)}fsrc/${key}`,
							false,
						]);
						Reflect.apply(send, xhr, []);
						if (Reflect.apply(statusOf, xhr, []) !== 200) return null;
						const full = Reflect.apply(textOf, xhr, []) as string;
						return typeof start === 'number' && typeof end === 'number'
							? full.slice(start, end)
							: full;
					} catch {
						return null;
					}
				});
			}
		}
		this.blocking = !!init.adblock;
		this.obfuscateDom = init.obfuscateDom;
		this.frameBridge = init.frameBridge;
		this.hostIsolated = !!init.isolated;
		this.fingerprintOn = init.fingerprintOn ?? [...FP_DEFAULT_ON_SURFACES];
		this.fingerprintSeed = init.fingerprintSeed ?? 0;
		this.syncAnswers = init.syncAnswers;
		this.syncFrozen = !!init.syncFrozen;
		this.fileRoutes = !!init.fileRoutes;
		this.srcdocCalls = !!init.srcdocCalls;
		this.syncSeed = init.syncSeed;
		// a stale cached bundle next to a new service worker: say so once,
		// the page still gets its best effort
		if (init.build && init.build !== BUILD)
			console.error(
				`Stomp: this inject bundle is build ${BUILD} but the service worker is build ${init.build}; hard-reload the page`,
			);
		this.isDOM = false;
		this.isWorker = false;
		const navigator = global.navigator as
			(Navigator & { serviceWorker?: ServiceWorkerContainer }) | undefined;
		// a frame's initial about:blank (no worker controls one): its getters
		// are taken now, before the Navigator module may remove them
		const container = global.Navigator
			? Reflect.getOwnPropertyDescriptor(
					global.Navigator.prototype,
					'serviceWorker',
				)?.get
			: undefined;
		const controller = global.ServiceWorkerContainer
			? Reflect.getOwnPropertyDescriptor(
					global.ServiceWorkerContainer.prototype,
					'controller',
				)?.get
			: undefined;
		if (
			global !== globalThis &&
			navigator &&
			container &&
			controller &&
			nativeQueueMicrotask &&
			typeof global.fetch === 'function' &&
			global.location?.href === 'about:blank'
		) {
			const blank = (this.#blank = {
				document: global.document,
				fetch: global.fetch,
				container: container as () => ServiceWorkerContainer | undefined,
				controller: controller as () => ServiceWorker | null,
				waiting: [] as
					((container: ServiceWorkerContainer) => void)[] | undefined,
			});
			Reflect.apply(nativeQueueMicrotask, undefined, [
				() => {
					if (navigationPending(global)) return;
					const waiting = blank.waiting!;
					blank.waiting = undefined;
					try {
						this.#serviceWorkerContainer = Reflect.apply(
							container,
							navigator,
							[],
						);
					} catch (error) {
						// an opaque origin's: none
					}
					const read = this.#serviceWorkerContainer;
					if (read) for (const listen of waiting) listen(read);
				},
			]);
		} else {
			this.#serviceWorkerContainer = navigator?.serviceWorker;
			if (global !== globalThis && typeof global.fetch === 'function')
				this.#windowFetch = global.fetch;
		}
		this.#serviceWorkerPostMessage = (
			global.ServiceWorker as typeof ServiceWorker | undefined
		)?.prototype.postMessage as PostMessage | undefined;
		this.#portPostMessage = (
			global.MessagePort as typeof MessagePort | undefined
		)?.prototype.postMessage as PostMessage | undefined;
		this.#workerPostMessage = (global.Worker as typeof Worker | undefined)
			?.prototype.postMessage as PostMessage | undefined;
	}
	/**
	 * Whether STomp protects the given fingerprint surface for this document
	 * (its host opted the surface in, or it is on by default:
	 * config.fingerprintOn). A surface's hook calls this once, at apply time,
	 * and installs nothing when it is off, so a surface left at its default
	 * costs one array check and no heap.
	 */
	emulatesFingerprint(surface: FpSurface): boolean {
		return this.fingerprintOn.includes(surface);
	}
	get config(): Config {
		const cfg: Config = {
			directory: this.directory,
			scope: this.scope,
			codec: codecType(this.codec),
		};
		if (this.profile) cfg.profile = this.profile;
		if (this.configuredUserAgent) cfg.userAgent = this.configuredUserAgent;
		if (this.openTab) cfg.openTab = true;
		if (this.workerTransport) cfg.workerTransport = true;
		if (this.build) cfg.build = this.build;
		if (!this.allowInvalidJs) cfg.allowInvalidJs = false;
		if (!this.membrane) cfg.membrane = false;
		if (this.passkeys) cfg.passkeys = this.passkeys;
		if (!this.serviceWorkers) cfg.serviceWorkers = false;
		if (this.wasmRewriter) cfg.rewriter = 'wasm';
		if (!this.codecModule) cfg.codecModule = false;
		if (this.assets) cfg.assets = this.assets;
		if (this.blocking) cfg.adblock = true;
		if (this.obfuscateDom) cfg.obfuscateDom = this.obfuscateDom;
		if (this.frameBridge) cfg.frameBridge = this.frameBridge;
		if (this.hostIsolated) cfg.isolated = true;
		if (!sameSurfaceSet(this.fingerprintOn, FP_DEFAULT_ON_SURFACES))
			cfg.fingerprintOn = this.fingerprintOn;
		if (this.fingerprintSeed) cfg.fingerprintSeed = this.fingerprintSeed;
		if (this.#customNames) cfg.names = this.names;
		if (this.hooks) cfg.hooks = this.hooks;
		if (this.sites) cfg.sites = this.sites;
		if (this.syncFrozen) cfg.syncFrozen = true;
		if (this.fileRoutes) cfg.fileRoutes = true;
		if (this.srcdocCalls) cfg.srcdocCalls = true;
		return cfg;
	}
	/**
	 * Bare-compatible client for this context, backed by the controller's
	 * transport. Created on first use so contexts that never open a WebSocket
	 * don't hold a port.
	 */
	get bare(): BareCompatibleClient {
		if (!this.#bare) this.#bare = this.makeBare(this.ownTransportPort());

		return this.#bare;
	}
	/**
	 * The client over `port` (src/inject/bareClient.ts): a document's bundle
	 * has it as a deferred part, a worker's carries it
	 */
	protected makeBare(
		port: MessagePort | Promise<MessagePort>,
	): BareCompatibleClient {
		void port;
		throw new TypeError('Stomp: no transport client here');
	}
	/**
	 * The port this context's own transport talks over.
	 * Documents ask the service worker; workers are handed one by their creator.
	 */
	protected ownTransportPort(): MessagePort | Promise<MessagePort> {
		return this.requestTransportPort();
	}
	/** whether a service worker controls this realm (its routed requests reach the worker) */
	get controlled(): boolean {
		try {
			return !!this.#container()?.controller;
		} catch (error) {
			return false;
		}
	}
	/**
	 * @internal the sizes the document's body had, [encoded, decoded], when
	 * the shell is not what the browser counted it by (its markup came after
	 * the shell, DocumentClient loadHTMLStream); for its navigation timing
	 */
	documentSizes: [number, number] | null = null;
	/**
	 * @internal a native fetch that runs in this client's realm: this
	 * bundle's, or the window's own when another realm's bundle made this
	 * client (#ownFetch)
	 */
	nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const own = this.#ownFetch();
		return own
			? Reflect.apply(own, this.global, [input, init])
			: fetch(input, init);
	}
	/**
	 * The nearest client whose document a service worker controls: this one,
	 * or an ancestor up the chain of each client's native parent (the
	 * page-facing getter hands a frame of another origin, or an opaque one,
	 * the restricted stand-in). Null when there is none.
	 */
	controlledClient(): Client | null {
		return this.#nearest((client) => client.controlled);
	}
	/**
	 * The nearest client `test` is true of: this one, or an ancestor up the
	 * chain of each client's native parent. Null when there is none
	 */
	#nearest(test: (client: Client) => unknown): Client | null {
		if (test(this)) return this;
		if (!this.isDOM) return null;
		const parentOf = (client: Client) =>
			(client as unknown as { parent?: typeof globalThis }).parent;
		let below: typeof globalThis = this.global;
		let parent = parentOf(this);
		for (let depth = 0; depth < 16; depth++) {
			try {
				if (!parent || parent === below) break;
				const next = (parent as unknown as Record<string, Client | undefined>)[
					this.names.client
				];
				if (!next) break;
				if (test(next)) return next;
				below = next.global;
				parent = parentOf(next);
			} catch (error) {
				// a cross-origin ancestor ends the walk
				break;
			}
		}
		return null;
	}
	/**
	 * The nearest client that can ask a service worker for a transport: the
	 * nearest controlled one up this realm's frames (controlledClient), else
	 * up the frames of the window that opened their top (an about:blank
	 * popup, a frame of one). Null when there is none.
	 */
	transportClient(depth = 0): Client | null {
		const found = this.controlledClient();
		if (found || depth >= 8) return found;
		return this.openerClient()?.transportClient(depth + 1) ?? null;
	}
	/** the client of the window that opened this realm's top, of this bundle's kind (DocumentClient); a worker has none */
	protected openerClient(): Client | null {
		return null;
	}
	/** the nearest client whose document is a routed page of its controller: this one or an ancestor */
	routedClient(): Client | null {
		const routed = (client: Client) => {
			try {
				const { origin, href } = client.global.location;
				return (
					client.controlled && href.startsWith(`${origin}${client.directory}`)
				);
			} catch (error) {
				return false;
			}
		};
		return this.#nearest(routed);
	}
	/**
	 * The nearest client whose document a call page wrote into itself (just
	 * call stomp, src/inject/dom/calledHooks.ts): this one or an ancestor.
	 * Its URL is the call page's, so it is no routedClient, and the worker
	 * knows its origin by the call (src/server/srcdocVouches.ts bindCalled)
	 */
	calledClient(): Client | null {
		return this.#nearest(
			(client) =>
				client.controlled && !!(client as { called?: unknown }).called,
		);
	}
	/**
	 * The fetch a routed request goes through: this realm's own when a service
	 * worker controls it, else the nearest controlled ancestor's. An object's
	 * or embed's document is not controlled (Chrome never hands their loads
	 * to a service worker), so its routed requests would miss the worker and
	 * reach the proxy origin's server.
	 */
	routedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
		const own = this.#ownFetch();
		if (own) return Reflect.apply(own, this.global, [input, init]);
		const client = this.controlledClient();
		if (!client || client === this) return fetch(input, init);
		// through the ancestor's realm the request's client is the ancestor,
		// whose URL would be the referrer. An about:blank document's URL strips
		// to no referrer (a request that names one keeps it, under the policy
		// about:blank inherited, which is the ancestor's)
		let blank = false;
		try {
			const href = this.global.location.href;
			blank =
				href.length >= 11 &&
				href.charCodeAt(0) === 97 &&
				href.startsWith('about:blank') &&
				(href.length === 11 ||
					href.charCodeAt(11) === 63 ||
					href.charCodeAt(11) === 35);
		} catch (error) {
			// a window being torn down: as the ancestor
		}
		const named =
			init?.referrer !== undefined && init.referrer !== 'about:client';
		// a Request's members are getters a spread would not copy (it may be
		// this document's realm's, which the bundle's Request is not)
		if (blank && !named)
			init =
				init instanceof Request || init instanceof this.global.Request
					? new Request(init as Request, {
							referrer: '',
							referrerPolicy: 'no-referrer',
						})
					: { ...init, referrer: '', referrerPolicy: 'no-referrer' };
		// the load is this document's, though the ancestor's realm makes it:
		// the ancestor's resource timing entry of it is told apart by its
		// URL and by when it started (noteChildLoad)
		const clock = client.global.performance;
		const now = () =>
			nativeNow && clock ? (Reflect.apply(nativeNow, clock, []) as number) : 0;
		const from = now();
		const answer = client.nativeFetch(input, init);
		try {
			const target =
				typeof input === 'string'
					? input
					: input instanceof URL || input instanceof this.global.URL
						? (input as URL).href
						: (input as Request).url;
			const routed = new URL(target, client.global.location.href);
			routed.hash = '';
			client.noteChildLoad(routed.href, from, now(), this);
		} catch (error) {
			// no URL to know the entry by: it stays the ancestor's
		}
		return answer;
	}
	/**
	 * The window's own fetch, when this client was made for a frame's
	 * initial about:blank and the window now shows the document the frame
	 * navigated to, which a worker controls: the page's requests reach this
	 * client's hooks, and are that document's (its client, its policies, its
	 * referrer), not this client's ancestor's. And when another realm's
	 * bundle made this client for a document a worker controls
	 * (#windowFetch). Null otherwise.
	 */
	#ownFetch(): typeof fetch | null {
		const blank = this.#blank;
		if (!blank)
			return this.#windowFetch && this.controlled ? this.#windowFetch : null;
		try {
			if (Reflect.get(this.global, 'document') === blank.document) return null;
			const container = Reflect.apply(
				blank.container,
				Reflect.get(this.global, 'navigator'),
				[],
			);
			return container && Reflect.apply(blank.controller, container, [])
				? blank.fetch
				: null;
		} catch (error) {
			// a window being torn down: as before
			return null;
		}
	}
	/**
	 * The loads this context made for documents below it that no worker
	 * controls (routedFetch): by the URL the browser has, between two
	 * readings of this context's clock, and whose it is
	 */
	childLoads: { url: string; from: number; to: number; of: Client }[] = [];
	/**
	 * The resource timing entries of the loads an ancestor made for this
	 * document (its own, natively): the ancestor's, which hides them from
	 * its own page, in the order their loads ended
	 */
	adoptedLoads: object[] = [];
	noteChildLoad(url: string, from: number, to: number, of: Client) {
		this.childLoads.push({ url, from, to, of });
		// (a load that never ends has no entry to take its note)
		if (this.childLoads.length > 64) this.childLoads.shift();
	}
	/**
	 * post to the service worker that controls this document; whether it
	 * went. With `throws`, a message that cannot be cloned throws (the page's
	 * own postMessage to an emulated service worker)
	 */
	postToWorker(
		message: object,
		transfer: Transferable[] = [],
		throws = false,
	): boolean {
		try {
			return this.#post(message, transfer);
		} catch (error) {
			if (throws) throw error;
			return false;
		}
	}
	/**
	 * post to the service worker: the one that controls this document, else
	 * offline.html's (OFFLINE_WORKER); whether there was one
	 */
	#post(message: object, transfer: Transferable[]): boolean {
		const controller = this.#container()?.controller;
		if (controller && this.#serviceWorkerPostMessage) {
			this.#serviceWorkerPostMessage.call(controller, message, transfer);
			return true;
		}
		const port = this.#offlineAbove();
		if (!port || !this.#portPostMessage) return false;
		this.#portPostMessage.call(port, message, transfer);
		return true;
	}
	/** offline.html's port of this document, else of the nearest one above it that has it (a frame the page made) */
	#offlineAbove(): MessagePort | null {
		const found = this.#nearest((client) => client.#offlineWorker);
		return found ? found.#offlineWorker : null;
	}
	/**
	 * The routed URL of an inline document (src/server/inline.ts) for markup
	 * the page made itself: registered with the worker under a fresh token by
	 * the nearest controlled document, and served once, rewritten by the
	 * worker, at `<address>inline:<token>/<referrer URL>`. A frame navigated
	 * there is controlled, so its subresources reach the worker. `url` is the
	 * document's URL as its readbacks show it; `referrer` is what the worker
	 * takes as its URL for the Referer of its requests (about:blank or data:
	 * send none). Null when no controlled document can register it, or the
	 * markup is too large.
	 */
	inlineDocument(
		markup: string,
		url: string,
		referrer: string,
		blob?: Blob | string,
		isolated?: boolean,
		cross?: boolean,
	): string | null {
		if (markup.length > INLINE_DOCUMENT_MAX) return null;
		// registered by a routed document of this controller (the worker takes
		// registrations from those only: an about:blank or srcdoc document's
		// URL says nothing about which controller it belongs to)
		const client = this.routedClient();
		if (!client) return null;
		const token = this.#token();
		const payload: Record<string, unknown> = {
			directory: client.directory,
			token,
			markup,
			url,
		};
		if (blob) payload.blob = blob;
		if (isolated) payload.isolated = isolated;
		if (cross || (this as { crossCarried?: boolean }).crossCarried)
			payload.cross = true;
		if (!client.postToWorker({ [INLINE_DOCUMENT]: payload })) return null;
		const origin = client.originOf(client.global.location);
		const encoded = new StompURL(
			referrer,
			client.codec,
			`${origin}${client.directory}`,
		).encode();
		return `${origin}${client.directory}inline:${token}/${encoded}`;
	}

	/** 16 random bytes in base64url, for the worker's single-use tokens */
	#token(): string {
		const bytes = new Uint8Array(16);
		this.global.crypto.getRandomValues(bytes);
		const alphabet =
			'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
		let out = '';
		for (let i = 0; i < 15; i += 3) {
			const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
			out +=
				alphabet[(n >> 18) & 63] +
				alphabet[(n >> 12) & 63] +
				alphabet[(n >> 6) & 63] +
				alphabet[n & 63];
		}
		const last = bytes[15] << 16;
		return out + alphabet[(last >> 18) & 63] + alphabet[(last >> 12) & 63];
	}

	/**
	 * An about:srcdoc document tells the worker whose it is, before any of
	 * the page's script runs. Its URL names no origin, and under a
	 * no-referrer policy its requests carry no Referer either, so the worker
	 * would judge them as an opaque origin's. The nearest routed ancestor,
	 * whose route names its real origin and partition, vouches for a token
	 * this document makes, and this document's own client claims it with a
	 * request (SRCDOC_VOUCH, SRCDOC_CLAIM): each load binds itself, so a frame that
	 * loads again is bound again. A document with no such ancestor, or an
	 * opaque one (sandboxed without allow-same-origin), claims nothing, which
	 * tells the worker not to wait for it.
	 */
	#bindSrcdoc() {
		if (!this.isDOM) return;
		try {
			if (this.global.location.href !== 'about:srcdoc') return;
		} catch (error) {
			return;
		}
		let token = '';
		try {
			const client = this.opaqueRequests ? null : this.routedClient();
			if (client && client !== this) {
				const minted = this.#token();
				if (
					client.postToWorker({
						[SRCDOC_VOUCH]: { directory: client.directory, token: minted },
					})
				)
					token = minted;
			}
		} catch (error) {
			// an ancestor that cannot vouch: claims nothing
		}
		// a request of its own: the worker reads its client from it (WebKit
		// reports a srcdoc document's message as its parent's client's)
		this.nativeFetch(`${this.directory}${SRCDOC_CLAIM}/${token}`, {
			mode: 'no-cors',
		}).catch(() => {});
	}

	/**
	 * Tell the service worker the page aborted the request it sent with this
	 * id (the browser does not relay a fetch's abort to the worker): the
	 * worker stops waiting for the origin and reports the request as aborted.
	 */
	abortRequest(id: string) {
		try {
			this.#post({ [ABORT_REQUEST]: id }, []);
		} catch (error) {
			// the worker is gone: nothing to tell
		}
	}
	/**
	 * Ask the controller (through the service worker) to serve a transport on
	 * a fresh port and return our end of it. `worker`: the blob: URL the
	 * worker it is for starts from (InitRemoteTransportMessage).
	 */
	requestTransportPort(worker?: string): MessagePort {
		const controller = this.#container()?.controller;

		if (
			(!controller || !this.#serviceWorkerPostMessage) &&
			!this.#offlineWorker
		) {
			// a document no service worker controls (an about:blank frame or
			// popup, a document written into one): the nearest one a worker
			// controls asks for it, as its beacons and fetches go
			const via = this.transportClient();
			if (via && via !== this) return via.requestTransportPort(worker);
			if (!this.#offlineAbove())
				throw new Error(
					'Stomp: no service worker controller available to obtain a transport',
				);
		}

		// made with the browser's own MessageChannel and getters: a page that
		// redefined them would be handed this context's transport
		const [mine, theirs] = privateChannel();

		const initMsg: { directory: string; worker?: string } = {
			directory: this.directory,
		};
		if (worker) initMsg.worker = worker;
		this.#post(
			{
				[INIT_REMOTE_TRANSPORT]: initMsg,
			},
			[theirs],
		);

		return mine;
	}
	/** @internal how this realm's rewrites went (rewriter.ts rewriteCounts; tests) */
	get rewriteCounts() {
		return rewriteCounts();
	}
	/**
	 * Ask the controller (through the service worker) for the wasm modules
	 * it compiled (`rewriter: 'wasm'`), each handed to `adopt` when the
	 * answer arrives. A compiled module is posted only within an agent
	 * cluster: a document outside the controller's (a tab opened with
	 * noopener) hears a messageerror instead and keeps the JavaScript
	 * rewriter, as every document does until the answer is in.
	 */
	requestModules(adopt: (name: string, module: WebAssembly.Module) => void) {
		const controller = this.#container()?.controller;
		if (!controller || !this.#serviceWorkerPostMessage) return;
		// made, started, listened to and closed with what the page cannot
		// replace (src/transport/ports.ts), and only a message the browser
		// delivered from the worker's end is heard: a module the page played
		// on this port as a MessageEvent of its own would be the rewriter of
		// everything this top and every frame under it evaluate, whatever
		// their site
		const [port, theirs] = privateChannel();
		// the workers this context starts meanwhile are sent them too
		this.expectModules();
		listenOn(port, 'message', (event) => {
			if (!messageOf(event)) return;
			const modules = readModules(event, PAGE_MODULES);
			if (modules)
				for (const name in modules)
					if (Object.prototype.hasOwnProperty.call(modules, name))
						adopt(name, modules[name]);
			this.holdModules(modules);
			closePort(port);
		});
		listenOn(port, 'messageerror', (event) => {
			if (!messageOf(event)) return;
			this.holdModules(null);
			closePort(port);
		});
		startPort(port);
		try {
			this.#serviceWorkerPostMessage.call(
				controller,
				{ [INIT_PAGE_MODULES]: { directory: this.directory } },
				[theirs],
			);
		} catch (error) {
			this.holdModules(null);
			closePort(port);
		}
	}
	/** the compiled wasm modules this context was handed: what a dedicated worker it starts is handed in turn */
	#modules: HandedModules | null = null;
	/**
	 * The far ends of the ports given to the workers this context started
	 * while its own modules were on their way (WORKER_MODULES): each is told
	 * when they arrive. Null when none are on their way.
	 */
	#modulePorts: MessagePort[] | null = null;
	/** @internal this context was promised its modules: a worker started before they arrive waits for them with it */
	expectModules() {
		if (!this.#modules) this.#modulePorts ??= [];
	}
	/** @internal the modules arrived (null: they never will), for this context's workers and for those that waited */
	holdModules(modules: HandedModules | null) {
		this.#modules = modules;
		const ports = this.#modulePorts;
		this.#modulePorts = null;
		if (!ports) return;
		for (const port of ports)
			try {
				// null as well: the worker stops waiting, and so do its own
				this.#portPostMessage!.call(port, { [WORKER_MODULES]: modules }, []);
			} catch (error) {
				// the worker is gone
			}
	}
	/** @internal the modules a worker started now is handed, or null */
	get workerModules(): HandedModules | null {
		return this.#modules;
	}
	/** @internal a port that hears this context's modules when they arrive (WORKER_MODULES), or null when none are on their way */
	laterModules(): MessagePort | null {
		if (!this.#modulePorts) return null;
		// the browser's own channel (src/transport/ports.ts): the page's
		// getters of its ports would hand the worker a port the page holds
		const [kept, handed] = privateChannel();
		this.#modulePorts.push(kept);
		return handed;
	}
	/**
	 * The client whose modules this context's workers are handed: its own,
	 * or for a document under a proxied top that top's, which asked for
	 * them for the library it shares (a document client decides)
	 */
	protected moduleHolder(): Client | null {
		return this;
	}
	/**
	 * Messages the service worker posts to this document (storage changes),
	 * on the container kept from before the page lost `navigator.serviceWorker`.
	 */
	/** whether this context is a child of a proxied document (a document client decides) */
	get nested(): boolean {
		return false;
	}
	/** the nested route marker for a navigation from this context (a document client decides) */
	get nestedRoute(): string | false {
		return false;
	}
	/**
	 * What a navigation of this context's own document to `destination` that
	 * makes a history entry goes to (`location.href`, `location.assign`,
	 * `location = url`): the document's address, or, where a document's
	 * Visited module says so, the link route the browser's history records
	 * (src/visited.ts)
	 */
	navigationRoute: (destination: URL) => string = (destination) =>
		routeHTML(
			new StompURL(destination, this.url),
			this.url,
			this.config,
			false,
			this.nestedRoute,
		);
	/**
	 * This context's storage partition (src/partition.ts): '' for a
	 * first-party context, `^<top-level site>` for one under a top-level
	 * document of another site. A document decides it, a worker takes its
	 * creator's.
	 */
	get partition(): string {
		return '';
	}
	/**
	 * What this context's stores are keyed by: its origin, and its
	 * partition after it (the name suffixes of the Partition, IndexedDB and
	 * Storage modules, the shared workers' names)
	 */
	get storageKey(): string {
		return `${this.url.url.origin}${this.partition}`;
	}
	/**
	 * The storage key as the native stores of the proxy origin name it (the
	 * `@<key>` suffix of the IndexedDB, Partition, Storage and Worker
	 * modules' names): in this context's profile (src/profile.ts), so the
	 * stores of one profile are never another's
	 */
	get nativeKey(): string {
		return nativeStoreKey(this.storageKey, this.profile);
	}
	/** the same of the first-party key (its origin alone): what a Storage Access handle's stores are named by */
	get firstPartyNativeKey(): string {
		return nativeStoreKey(this.url.url.origin, this.profile);
	}
	/**
	 * @internal a response reached this context; `jarHosts` are the hosts
	 * its Set-Cookie headers changed the jar for (JAR_MARKER)
	 */
	notifyResponse(jarHosts: readonly string[] = []) {
		for (const listener of this.responseListeners) listener(jarHosts);
	}
	/** the same, with the whole event (its ports): the emulated service workers' messages */
	onServiceWorkerEvent(listener: (event: MessageEvent) => void) {
		this.#onContainerMessage(listener, false);
	}
	onServiceWorkerMessage(listener: (data: unknown) => void) {
		this.#onContainerMessage(listener, true);
	}
	/**
	 * This client's listeners of its container's messages, which one
	 * listener of the container's calls in turn. The worker tells every
	 * window of each change of the jar and of storage, and a page with a
	 * few hundred ad frames got tens of thousands of these a minute: each
	 * module's listener of its own was a call into the page's realm per
	 * message (apnews.com's top document made 457,000 of them in 40 s).
	 */
	#containerListeners?: [(value: never) => void, boolean][];
	#onContainerMessage(listener: (value: never) => void, data: boolean) {
		if (this.#containerListeners) {
			this.#containerListeners.push([listener, data]);
			return;
		}
		const listeners: [(value: never) => void, boolean][] = [[listener, data]];
		this.#containerListeners = listeners;
		this.#onContainer((container) => {
			container.addEventListener('message', (event) => {
				// (as natively: one added now hears the next message, and one
				// that throws keeps none of the others from hearing this one)
				const count = listeners.length;
				let read = false;
				let value: unknown;
				let thrown: { error: unknown } | null = null;
				for (let index = 0; index < count; index++) {
					const entry = listeners[index];
					const wantsData = entry[1];
					if (wantsData && !read) {
						value = (event as MessageEvent).data;
						read = true;
					}
					try {
						entry[0]((wantsData ? value : event) as never);
					} catch (error) {
						thrown ??= { error };
					}
				}
				if (thrown) throw thrown.error;
			});
			container.startMessages?.();
		});
	}
	/** `listen` on this context's container, now or once it is read (#blank) */
	#onContainer(listen: (container: ServiceWorkerContainer) => void) {
		const container = this.#container();
		const waiting = this.#blank?.waiting;
		if (waiting) waiting.push(listen);
		else if (container) listen(container);
	}
	/**
	 * This context's service worker container. A client made for a frame's
	 * initial about:blank whose frame had a document to navigate to never
	 * read the about:blank's (navigationPending), and the browser keeps the
	 * window, with this client, for that document: once the window shows it,
	 * the container is that document's, read then (and what waited for it
	 * listens on it).
	 */
	#container(): ServiceWorkerContainer | undefined {
		const blank = this.#blank;
		if (!blank?.waiting) return this.#serviceWorkerContainer;
		try {
			if (Reflect.get(this.global, 'document') === blank.document) return;
			const container = Reflect.apply(
				blank.container,
				Reflect.get(this.global, 'navigator'),
				[],
			);
			if (!container) return;
			this.#serviceWorkerContainer = container;
			const waiting = blank.waiting;
			blank.waiting = undefined;
			for (const listen of waiting) listen(container);
			return container;
		} catch (error) {
			// a window being torn down, an opaque origin's: none
			return;
		}
	}
	/**
	 * Hand a freshly constructed dedicated worker its own transport port.
	 * The worker's inject bundle resolves it from the TRANSPORT_INIT message.
	 * `script`: the blob: URL the worker starts from, when it is one.
	 */
	/** the same, for a SharedWorker's port (the worker hears it on connect) */
	provisionPortTransport(port: MessagePort, script?: string) {
		try {
			const transport = this.requestTransportPort(script);
			this.#portPostMessage!.call(port, { [TRANSPORT_INIT]: true }, [
				transport,
			]);
		} catch (error) {
			console.warn(`${NO_TRANSPORT}shared worker`, error);
		}
	}
	provisionWorkerTransport(worker: Worker, script?: string) {
		// the worker's first message: its transport port, and with
		// `rewriter: 'wasm'` the modules this context holds, so they are
		// there before anything the page posts to the worker. Measured
		// (docs/rust-plan.md): a compiled module costs nothing to post,
		// 0.1 ms to instantiate and about 250 KB a worker. When they are
		// still on their way here, a port they will follow on
		const message: Record<string, unknown> = {};
		const transfer: Transferable[] = [];
		try {
			transfer.push(this.requestTransportPort(script));
			message[TRANSPORT_INIT] = true;
		} catch (error) {
			console.warn(`${NO_TRANSPORT}worker`, error);
		}
		let modules: HandedModules | null = null;
		if (this.wasmRewriter)
			try {
				const holder = this.moduleHolder();
				modules = holder?.workerModules ?? null;
				if (modules) message[WORKER_MODULES] = modules;
				else if (typeof holder?.laterModules === 'function') {
					const later = holder.laterModules();
					if (later) {
						message[WORKER_MODULES] = true;
						transfer.push(later);
					}
				}
			} catch (error) {
				// a top of another kind: the worker rewrites in JavaScript
			}
		if (!transfer.length && !modules) return;
		try {
			this.#workerPostMessage!.call(worker, message, transfer);
		} catch (error) {
			// modules that cannot be posted after all: the port alone
			if (!modules || !message[TRANSPORT_INIT]) return;
			try {
				this.#workerPostMessage!.call(
					worker,
					{ [TRANSPORT_INIT]: true },
					transfer,
				);
			} catch (failed) {
				console.warn(`${NO_TRANSPORT}worker`, failed);
			}
		}
	}
	/*
	 called once all modules are created
	 apis can be called, functions can be hooked
	*/
	/**
	 * @param deferPost the HTML shell's loadHTML follows and runs the post
	 * hook itself, after its document.open (which drops every listener a
	 * hook registered before it)
	 */
	apply(deferPost = false) {
		this.#bindSrcdoc();
		this.runHook('pre');
		for (const module of this.modules.values()) {
			if (module.apply) {
				module.apply();
			}
		}

		this.applied = true;
		if (!deferPost) this.runHook('post');
	}
	/**
	 * Run the host's code for `phase` in this realm (src/hooks.ts): raw, with
	 * the realm's real globals, one argument. A throw never reaches the shell:
	 * it is logged here and reported to the host (`hookerror`); a promise it
	 * returns is not awaited, its rejection is reported the same way.
	 */
	/** whether the host's hooks run here (a document whose scripts are off runs none) */
	protected runsHooks(): boolean {
		return true;
	}
	runHook(phase: HookPhase) {
		const source = this.hooks?.[phase];
		if (!source) return;
		if (this.isWorker && !this.hooks?.workers) return;
		if (!this.runsHooks()) return;
		const context = this.hookContext(phase);
		const report = (error: unknown) => {
			// by its shape, not its class: the hook threw an Error of its own
			// realm, which for an about:blank child is not this bundle's (the
			// page's realm runs it)
			const thrown =
				typeof error === 'object' && error !== null
					? (error as { message?: unknown; stack?: unknown })
					: null;
			const message =
				thrown && typeof thrown.message === 'string'
					? thrown.message
					: String(error);
			const stack =
				thrown && typeof thrown.stack === 'string' ? thrown.stack : undefined;
			console.error(
				`Stomp: the host's ${phase} hook threw in ${context.url}: ${message}`,
			);
			const hookErr: Parameters<typeof this.reportHookError>[0] = {
				phase,
				kind: context.kind,
				url: context.url,
				message,
			};
			if (stack) hookErr.stack = stack;
			this.reportHookError(hookErr);
		};
		try {
			const hook =
				this.compile(['stomp'], source) ??
				new this.#nativeFunction('stomp', source);
			// (what it registers as it runs is the host's: the demo's hook
			// listens for `navigate`, which counted as the page's turned link
			// routes off in every document, src/inject/dom/modules/Visited.ts)
			let result: unknown;
			this.hookRuns = true;
			try {
				result = Reflect.apply(hook, this.global, [context]);
			} finally {
				this.hookRuns = false;
			}
			if (
				typeof result === 'object' &&
				result !== null &&
				typeof (result as Promise<unknown>).then === 'function'
			)
				(result as Promise<unknown>).then(undefined, report);
		} catch (error) {
			report(error);
		}
	}
	/**
	 * The page's code behind the code a violation's sample shows (the
	 * first 40 characters, with 'report-sample'): what the rewriter made of
	 * the last strings the page evaluated, by the start of each
	 */
	readonly #codeSamples = new LazyMap<string, string>();
	/** note that the page's code `page` was evaluated as `native` (codeSample) */
	noteCodeSample(native: string, page: string) {
		if (native === page) return;
		// the rewritten code's start, long enough that a violation's sample
		// (the browser's own truncation of the same string) is a prefix of it
		const key = native.slice(0, SAMPLE_LENGTH + 8);
		this.#codeSamples.delete(key);
		this.#codeSamples.set(key, page.slice(0, SAMPLE_LENGTH));
		if (this.#codeSamples.size > 16)
			this.#codeSamples.delete(this.#codeSamples.keys().next().value!);
	}
	/**
	 * The page's sample for a violation's `sample` of code it evaluated, or
	 * the sample as it is. The browser reports its own truncation of the
	 * rewritten string (the first 40 code units, trailing whitespace
	 * trimmed), which is a prefix of the key stored for it (noteCodeSample).
	 */
	codeSample(sample: string): string {
		const direct = this.#codeSamples.get(sample);
		if (direct !== undefined) return direct;
		for (const [key, page] of this.#codeSamples.entries())
			if (key.startsWith(sample)) return page;
		return sample;
	}
	/**
	 * A function of the realm's made from `source` with `parameters`, where
	 * its policy refuses code made from a string (a document makes it with
	 * a script that carries its nonce, DocumentClient), else null: the
	 * realm's own Function makes it
	 */
	compile(parameters: string[], source: string): Function | null {
		if (this.scriptFacts.evaluates)
			return trustedFunction(this.global, parameters, source);
		throw new this.global.EvalError(
			'Stomp: this context refuses code made from a string',
		);
	}
	/** what a hook is handed; documents add what they know (DocumentClient) */
	protected hookContext(phase: HookPhase): HookContext {
		const global = this.global as unknown as Record<string, unknown>;
		const rawId = this.directory.startsWith(this.scope)
			? this.directory.slice(this.scope.length)
			: '';
		const id = rawId.endsWith('/') ? rawId.slice(0, -1) : rawId;
		const ctx: HookContext = {
			url: this.url.toString(),
			origin: this.url.url.origin,
			isTop: false,
			nested: false,
			kind:
				typeof global.SharedWorkerGlobalScope === 'function'
					? 'sharedWorker'
					: 'worker',
			phase,
			names: this.names,
			window: this.global,
		};
		if (id) ctx.frameId = id;
		return ctx;
	}
	/** a document posts the report to the host; a worker has nobody to tell */
	protected reportHookError(_info: HookErrorInfo): void {}
	addModule(Module: ModuleCtor) {
		this.modules.set(Module, new Module(this));
	}
	getModule<T extends ModuleCtor>(Module: T): InstanceType<T> | undefined {
		if (!this.modules.has(Module)) {
			return undefined;
		}
		return <InstanceType<T>>this.modules.get(Module);
	}
}

/** how much of the code a violation's sample shows (measured) */
const SAMPLE_LENGTH = 40;
/** the start of the warning for a worker whose transport could not be handed over */
const NO_TRANSPORT = 'Stomp: could not provision a transport for a ';

export function createClientFactory<T>(
	Client: {
		new (init: ParsedConfig, global: typeof globalThis): T;
	},
	initClient: (client: T) => void,
) {
	return function (config: Config, codecKey: string) {
		delete globalThis.createClient;

		// before the client reads its own address (src/wasm/codec.ts)
		if (config.codecModule === false) forbidCodecModule();

		const client = new Client(parseConfig(config, codecKey), globalThis);

		initClient(client);

		Reflect.defineProperty(globalThis, helperNames(config).client, {
			value: client,
			configurable: false,
			enumerable: false,
		});
	};
}
