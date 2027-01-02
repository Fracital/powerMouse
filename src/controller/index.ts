import type {
	ProxyTransport,
	RawHeaders,
	WebSocketDataType,
} from '@mercuryworkshop/proxy-transports';
import { acceptLanguage } from '../acceptLanguage';
import { decodeBase64 } from '../base64';
import {
	maskAdblockSnapshot,
	maskAdblockSnapshotSync,
	SNAPSHOT_MASK_PREFIX,
	SNAPSHOT_MASK_XOR,
	unmaskAdblockSnapshot,
} from '../blocker/snapshotMask';
import {
	ADBLOCK_PORT,
	resolveAdblockOptions,
	withAdblockLists,
	type AdblockApplied,
	type AdblockInit,
	type AdblockList,
	type AdblockOptions,
	type AdSlotHandle,
	type AdSlotKind,
	type SiteShields,
} from '../blocker/types';
import type GenericCodec from '../Codecs';
import {
	assetFile,
	assetName,
	Assets,
	Config,
	ConfigCodec,
	DEFAULT_ASSETS,
	FRAME_BRIDGE,
	parseConfig,
	WASM_ASSETS,
	type BundleAsset,
	type HostGeometry,
} from '../config';
import { parseCrx } from '../extensions/crx';
import { extensionOfHost } from '../extensions/origin';
import { permissionMessages } from '../extensions/permissionMessages';
import type {
	ExtensionCommand,
	ExtensionInfo,
	ExtensionPromptAnswer,
	ExtensionPromptRequest,
	ExtensionsChange,
	Manifest,
} from '../extensions/types';
import {
	helperNames,
	mintClientName,
	validateNames,
	type HelperNames,
} from '../helperNames';
import {
	resolveHooks,
	validateHooks,
	type HookErrorInfo,
	type InitHooks,
} from '../hooks';
import type { IsolationEngine } from '../isolation';
import { askHost } from '../passkeys/host';
import type {
	PasskeyAnswer,
	PasskeyCommand,
	PasskeyInfo,
	PasskeyManager,
	PasskeyPrompt,
	PasskeyRequest as PasskeyRequestBase,
	PasskeysConfig,
	PasskeysInit as PasskeysInitOf,
} from '../passkeys/types';
import {
	checkProfile,
	profileOfScript,
	profileScriptURL,
	releaseProfile,
	storeName,
	useProfile,
} from '../profile';
import { coreFile, injectDocumentFile, libraryFile } from '../routeURL';
import { Blocker, type BlockerLike, type Decision } from '../server/blocker';
import type { DnrCommand } from '../server/dnr';
import { JAR_DATABASE, JAR_STORE } from '../server/jarDB';
import { RemoteBlocker } from '../server/remoteBlocker';
import { isUrlLike, urlLike } from '../StompURL';
import { startCarrierHost, useCarrierHost } from '../transport/carrierClient';
import { constructTransport, resolveHttp3 } from '../transport/construct';
import { jarChanged, serveJar } from '../transport/jarServer';
import {
	HolyWispControlClient,
	isLoopbackHost,
	LoopbackRouter,
	normalizeHostname,
	parseHostsFile,
	UnifiedHostsTable,
	type HolyWispControlClientOptions,
	type HolyWispHostEntry,
	type HolyWispInfo,
	type HolyWispListenerEntry,
	type HostSource,
	type LoopbackBinding,
	type LoopbackBindIp,
	type LoopbackBindOptions,
	type LoopbackHttpHandler,
	type LoopbackHttpRequest,
	type LoopbackListenerInfo,
	type LoopbackProto,
	type UnifiedHostRecord,
} from '../transport/localNetwork';
import {
	ACTIVATED,
	BLOCKER_SERVE,
	BlockerServeMessage,
	CALL_TOKEN_DIGITS,
	CLIENT_HINTS,
	CLIENT_ID,
	ClientHintsReport,
	CONTROLLER_CLOSE,
	CONTROLLER_INIT,
	CONTROLLER_MODULES,
	CONTROLLER_RPC,
	Controllerbound,
	ControllerInitMessage,
	ControllerModulesMessage,
	CookieCommand,
	CookieRecord,
	CookieResult,
	EXTENSIONS_SERVE,
	ExtensionsServeMessage,
	FRAME_ENTRY,
	FRAME_MOVED,
	HANDSHAKE_REFUSED,
	HISTORY_RUN,
	HOOK_ERROR,
	KEEPALIVE_MS,
	NAVIGATE,
	NavigateInfo,
	NAVIGATION_STAYED,
	NAVIGATION_TYPE,
	OPEN_TAB,
	PAGE_MODULES,
	postToPort,
	RequestInfo,
	ReviveMessage,
	SOCKET_PARTITION,
	SOCKET_UPGRADE,
	STANDBY_DECLINED,
	SW_KICK,
	SW_PORT,
	SW_REVIVE,
	SW_WAKE,
	SWbound,
	TAB_LOAD,
	TRANSPORT_INIT,
	WORKER_MODULES,
} from '../transport/messages';
import type {
	HostReload,
	IdentityChooserRequest,
	PermissionRequestInfo,
	RequestRule,
	SiteArrival,
	TabLoad,
} from '../transport/messages';
import RemoteTransport from '../transport/RemoteTransport';
import { connectionLost } from '../transport/RevivingTransport';
import { RpcHelper } from '../transport/rpc';
import serveTransport, {
	type DecorateHandshake,
} from '../transport/serveTransport';
import { withSharedWorker } from '../transport/sharedWorker';
import StreamTransport from '../transport/StreamTransport';
import TransparentHttpTransport, {
	AdSessionTracker,
} from '../transport/transparentHttp';
import {
	transportLog,
	watchTransportNotes,
	type TransportNote,
} from '../transport/transportLog';
import TransportWorker from '../transport/TransportWorker';
import type { AdmitSession } from '../transport/webTransportHost';
import { watchCarrier, type CarrierInfo } from '../transport/wispWebTransport';
import { fastCanonicalOrigin } from '../urlShape';
import { userAgentIdentity } from '../userAgent';
import {
	ClientCacheManifest,
	EdgeBundleClient,
} from '../vdom/EdgeBundleClient';
import {
	createShadowFrame,
	DEFAULT_AD_RENDER_MODE,
	DEFAULT_RENDER_MODE,
	ShadowFrame,
	type RenderMode,
	type ShadowFrameOptions,
	type ShadowNavigateInit,
	type ShadowWebSocketConnector,
} from '../vdom/ShadowFrame';
import type { VdomResourceRequestInit } from '../vdom/vdomWorker';
import type { HostElementLike } from '../vdom/ViewportHost';
import { prewarmVdomWasmModules } from '../vdom/wasmModules';
import type {
	WorkerBinaryFetchFn,
	WorkerBinaryFetchResult,
} from '../vdom/WorkerDomBridge';
import { WorkerPool, type WorkerIsolationMode } from '../vdom/WorkerPool';
import { ADBLOCK_SNAPSHOT, BUILD } from '../version';
import { compileModule } from '../wasm/module';
import { capRewriteWorkers } from '../wasm/oom';
import { drawAccountChooser } from './accountChooser';
import {
	APART_ROUTE,
	ApartAgent,
	outOfReach,
	publishCore,
	type ApartCommand,
	type ApartFrameInfo,
} from './apart';
import { ClientFrames } from './clientFrames';
import { frameColorScheme, schemeOf } from './colorScheme';
import {
	codedError,
	ExtensionHub,
	Extensions,
	framesAsTabs,
	watchedList,
	type FramesAsTabs,
	type HubTabs,
	type TabEvent,
	type ToolbarCall,
} from './extensions';
import { GeometryWatch, sharedGeometry, shareGeometry } from './geometry';
import {
	answerRun,
	bindHistory,
	canTraverse,
	clientView,
	earlierWindows,
	framePath,
	noteActivation,
	noteBrowserNavigation,
	reloadWindow,
	stopWindow,
	tellHardReloads,
	tellSteps,
	traverse,
	type Direction,
	type ReportedEntry,
	type RunsExpectation,
	type RunState,
	type SiteHistoryAnswer,
	type SiteHistoryOp,
} from './history';
import { markHostInput } from './hostActivation';
import { hostReload } from './hostReload';
import {
	controllerId,
	fingerprintSeed,
	forgetControllerIds,
	keptControllerId,
	keptHelperNames,
	releaseControllerId,
} from './id';
import { probeIsolation } from './isolationProbe';
import { justCallStomp, type CalledFrame } from './justCallStomp';
import { mediaVerdict } from './mediaVerdict';
import type { ReloadOptions, StaleInfo, TransportDescriptor } from './messages';
import {
	decodeNativeBody,
	getNativeStats,
	hasNativeBridge,
	nativeFetch,
	type NativePoolStats,
} from './nativeBridge';
import { forgetProfile, profileWorker, serviceWorkerScript } from './profiles';
import { allowWithFocus, DEFAULT_SANDBOX } from './remote';
import RewriteWorkers, {
	DEFAULT_REWRITE_TIMEOUT_MS,
	defaultRewriteWorkers,
} from './rewriteWorkers';
import { createShields, type Shields } from './shields';
import { poolOrigins, slotAllow, type SitePoolInit } from './sitePool';
import {
	answerDecorate,
	decorateOver,
	SiteHub,
	type BrokeredPool,
	type BrokeredTransport,
	type FannedMethod,
	type SiteAgentHooks,
	type SiteFrameInfo,
	type SiteHistoryCommand,
} from './sites';
import { suggestThrough, type SuggestOptions } from './suggest';
import { measureSyncFreezesEarly, takeSyncFreezes } from './syncFreezes';
import { debugTransportStored, printNote } from './transportConsole';

const TEXT_HTML_RE = /^text\/html\b/i;
const COI_RE = /(^|;)\s*cross-origin-isolated(\s|;|$)/;

const ISO_SECOND_CACHE_MAX = 256;
const isoSecondCache = new Map<number, string>();
function cachedIsoString(ms: number): string {
	if (ms % 1000 !== 0) return new Date(ms).toISOString();
	let iso = isoSecondCache.get(ms);
	if (iso !== undefined) return iso;
	iso = new Date(ms).toISOString();
	if (isoSecondCache.size >= ISO_SECOND_CACHE_MAX) {
		const oldest = isoSecondCache.keys().next().value;
		if (oldest !== undefined) isoSecondCache.delete(oldest);
	}
	isoSecondCache.set(ms, iso);
	return iso;
}

const COOKIE_DATE_CACHE_MAX = 256;
const cookieDateCache = new Map<string, number>();

function isExplicitUtcDate(raw: string): boolean {
	const len = raw.length;
	if (len < 10 || len > 64) return false;
	const c1 = raw.charCodeAt(len - 1) | 32;
	if (c1 === 122) return true;
	const c2 = raw.charCodeAt(len - 2) | 32;
	const c3 = raw.charCodeAt(len - 3) | 32;
	return (
		(c3 === 103 && c2 === 109 && c1 === 116) ||
		(c3 === 117 && c2 === 116 && c1 === 99)
	);
}

function parseCookieDateCached(raw: string): number {
	if (!isExplicitUtcDate(raw)) return Date.parse(raw);
	const hit = cookieDateCache.get(raw);
	if (hit !== undefined) return hit;
	const parsed = Date.parse(raw);
	if (cookieDateCache.size >= COOKIE_DATE_CACHE_MAX) {
		const oldest = cookieDateCache.keys().next().value;
		if (oldest !== undefined) cookieDateCache.delete(oldest);
	}
	cookieDateCache.set(raw, parsed);
	return parsed;
}

export { default as SearchBuilder } from '../bootstrapper/SearchBuilder';
export {
	SEARCH_ENGINES,
	searchEngine,
	type SearchEngine,
} from '../bootstrapper/searchEngines';
export type { SuggestOptions } from './suggest';
export type { ProxyTransport } from '@mercuryworkshop/proxy-transports';
export type { Config, ConfigCodec } from '../config';

export { RemoteController, RemoteFrame, DEFAULT_SANDBOX } from './remote';
export { justCallStomp, CalledFrame } from './justCallStomp';
export type { CalledEntry, JustCallStompOptions } from './justCallStomp';
export {
	decodeNativeBody,
	getNativeHolyWispRuntime,
	getNativeStats,
	hasNativeBridge,
	nativeBatchFetch,
	nativeFetch,
	type NativeFetchInit,
	type NativeFetchRequest,
	type NativeFetchResult,
	type NativeFetchWireRequest,
	type NativePoolStats,
	type StompNativeBridge,
} from './nativeBridge';
export { Extensions } from './extensions';
export { ExtensionError } from '../extensions/types';
export type {
	ActionState,
	ClickResult,
	ExtensionAction,
	ExtensionErrorCode,
	ExtensionFiles,
	ExtensionInfo,
	ExtensionNotification,
	ExtensionOptions,
	ExtensionOrigin,
	ExtensionPrompt,
	ExtensionsChange,
	ExtensionSource,
	InstallOptions,
	Manifest as ExtensionManifest,
	PopupHandle,
	ChromeTheme,
	ThemeInfo,
} from '../extensions/types';
export type {
	RemoteControllerInit,
	RemotePasskeyRequest,
	RemotePasskeysInit,
	RemotePermissionRequest,
	RemoteRequestEvent,
} from './remote';
export type {
	PasskeyAnswer,
	PasskeyInfo,
	PasskeyManager,
} from '../passkeys/types';
export {
	HolyWispTransport,
	WispClient,
	type HolyWispTransportOptions,
	type WispCapabilities,
	type WispCarrierFactory,
	type WispClientOptions,
	type WispPipe,
} from '../transport/holywisp';
export type { TransportDescriptor, FrameInfo, ReloadOptions } from './messages';
export type {
	AdblockApplied,
	AdblockList,
	AdblockMode,
	AdblockOptions,
	AdSlotHandle,
	AdSlotInfo,
	AdSlotKind,
	AdSlotMountOptions,
	ShieldsMode,
	SiteShields,
} from '../blocker/types';
export type { Shields } from './shields';
export type { SitePoolInit } from './sitePool';
export type { ShardsOption } from '../transport/ShardedTransport';
export { default as Http3Transport } from '../transport/http3/Http3Transport';
export type {
	DatagramChannel,
	Http3Info,
	Http3Options,
	UdpOpener,
} from '../transport/http3/Http3Transport';
export {
	AdSessionTracker,
	compileDomainMatcher,
	default as TransparentHttpTransport,
} from '../transport/transparentHttp';
export type { TransparentHttpOptions } from '../transport/transparentHttp';
export {
	parseProxyConfig,
	parseWireGuardConfig,
} from '../transport/proxyTunnel';
export type {
	TcpProxyConfig,
	UpstreamProxyConfig,
	WireGuardProxyConfig,
} from '../transport/proxyTunnel';
export type { Http3DescriptorOptions } from '../transport/construct';
export type {
	CarrierInfo,
	WispWebTransportOptions,
} from '../transport/wispWebTransport';
export type {
	NavigateInfo,
	CookieRecord,
	RequestErrorKind,
	RequestInfo,
} from '../transport/messages';

const HEX_BYTES: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_BYTES[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();
const EMPTY_BYTES = new Uint8Array(0);
const BCP47_LANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function replaceUnderscore(s: string): string {
	let idx = s.indexOf('_');
	if (idx === -1) return s;
	let buf = '';
	let last = 0;
	while (idx !== -1) {
		buf += s.slice(last, idx) + '-';
		last = idx + 1;
		idx = s.indexOf('_', last);
	}
	return buf + s.slice(last);
}

function buildAcceptLanguage(): string {
	if (typeof navigator === 'undefined') return 'en-US,en;q=0.9';
	const langs = navigator.languages;
	if (langs && langs.length > 0) {
		let out = '';
		for (let i = 0; i < langs.length; i++) {
			const raw = langs[i];
			const s = replaceUnderscore(
				(typeof raw === 'string' ? raw : String(raw)).trim(),
			);
			if (BCP47_LANG_RE.test(s)) out = out ? `${out},${s}` : s;
		}
		return out || 'en-US,en;q=0.9';
	}
	const single = navigator.language;
	if (!single) return 'en-US,en;q=0.9';
	const s = replaceUnderscore(String(single).trim());
	return BCP47_LANG_RE.test(s) ? s : 'en-US,en;q=0.9';
}

function bytesToHex(bytes: Uint8Array): string {
	let out = '';
	for (let i = 0; i < bytes.length; i++) {
		out += HEX_BYTES[bytes[i]!];
	}
	return out;
}

function mintObfuscateKey(): string {
	return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

export interface ControllerInit {
	/**
	 * The registered STomp service worker, or its registration (from
	 * `StompController.register()` or `navigator.serviceWorker.register()`):
	 * then the controller takes its worker and waits for it to activate.
	 * Or the promise `StompController.register()` returns, unawaited: the
	 * controller starts its transport, rewrite workers and modules while a
	 * first visit's worker installs, and takes the registration when it
	 * comes (`serviceworker` is unset until then; `wait()` rejects if it
	 * does)
	 */
	serviceworker?:
		| ServiceWorker
		| ServiceWorkerRegistration
		| PromiseLike<ServiceWorkerRegistration>
		| false
		| null;
	/**
	 * Set to `false` to run in zero-Service-Worker direct-transport mode
	 * (for Worker/ShadowFrame rendering): skips Service Worker registration,
	 * activation, `bootEarly` (`core.wasm`/`blocker.wasm`/`rewriterLib.js`),
	 * `measureSyncFreezesEarly()`, SW handshake channels, and keepalive pings,
	 * starting only the off-main-thread `TransportWorker` (`RemoteTransport`).
	 */
	serviceWorker?: boolean;
	/** Alias for `serviceWorker: false` (direct-transport only, zero SW). */
	directOnly?: boolean;
	/**
	 * True when ShadowFrames execute on a remote worker (`remoteWorkerUrl`)
	 * where adblocking runs server-side: skips browser-side
	 * `adblock-snapshot.dat.gz` / `adblock-resources.json` / filter-list
	 * fetches while keeping adblock/shields state for `REMOTE_NAVIGATE` and
	 * for switching back to local mode.
	 */
	remoteMode?: boolean;
	/**
	 * The transport proxied traffic goes through. A TransportDescriptor
	 * (`{ module, options }`) is imported and constructed in a dedicated
	 * Worker the controller starts from `transportWorker.js` in `directory`
	 * (`host: 'page'` keeps it in this page); off the host page's thread, a
	 * proxied frame's synchronous XHR that needs the network completes
	 * instead of deadlocking. A ProxyTransport instance (an EpoxyTransport
	 * the host constructed) is served from this page, as before. Passing an
	 * existing `StompController` (or a `MessagePort` from
	 * `parent.shareTransport()`) shares that controller's transport worker
	 * and Wisp session without spawning a second worker or loading a second
	 * transport wasm module. See `transportHost` and the `transporthost` event.
	 */
	transport:
		ProxyTransport | TransportDescriptor | StompController | MessagePort;
	codec?: ConfigCodec;
	/**
	 * The Chrome user agent proxied sites see, including its full version (for
	 * example Chrome/158.0.0.0). Navigator, workers, requests and client hints
	 * share the Linux identity, or Android when the UA contains Android. Absent
	 * preserves the host browser's identity.
	 */
	userAgent?: string;
	/**
	 * URL of the directory `serviceworker` is scoped to and `dist/` is served
	 * from. Defaults to the directory of the current script, or of the page
	 * when loaded as a module.
	 */
	directory?: urlLike;
	/**
	 * The profile whose stores this controller's pages use (src/profile.ts,
	 * docs/tor.md "Profiles"): the cookie jar, storage partitions, caches,
	 * extensions, permissions, passkeys, the transport's memories and every
	 * store a proxied site makes natively, all apart from every other
	 * profile's on the same origin. Absent or '' is the default profile
	 * (the names STomp always used). A short lower-case name otherwise; its
	 * service worker is `serviceWorker.js?profile=<id>` (StompController.register
	 * with `profile`), and a worker of another profile refuses the
	 * controller. One page opens one profile's stores. `forgetProfile()`
	 * deletes a profile's stores.
	 */
	profile?: string;
	/**
	 * This controller's id, 1 to 32 characters of `[A-Za-z0-9_-]` (a TypeError
	 * otherwise); 8 random characters by default. It names the controller's
	 * address under the directory (`/stomp/<id>/`, `config.directory`), so two
	 * host tabs on one directory run two controllers side by side; the same id
	 * passed again replaces the earlier controller. Without one the
	 * controller keeps an id of its own from visit to visit, one for each
	 * controller open at once (src/controller/id.ts): the tab's history
	 * entries, reloads and copied links keep resolving, and the browser keeps
	 * the compiled code of the scripts proxied pages load (it does so only
	 * for the same URL, and every routed URL starts with the id). That id is
	 * known once `wait()` resolves (`id` is empty until then), and is
	 * forgotten with the cookies (`cookies.clear()` for every site).
	 */
	id?: string;
	/** origins allowed to frame proxied documents (CSP frame-ancestors) */
	frameAncestors?: string[];
	/**
	 * Default rendering backend for viewports: `'shadow'` (default) renders
	 * proxied documents inside closed ShadowRoots backed by threaded VDOM
	 * workers with zero real `<iframe>` elements; `'iframe'` selects legacy
	 * iframe rendering.
	 */
	renderMode?: RenderMode;
	/**
	 * Enables experimental server-side ready-state resuming (`PB_FLAG.SSR`).
	 * Disabled by default; fast 1-RTT `/_pb` network asset bundling stays on
	 * separately regardless of this flag.
	 */
	quickLoad?: boolean;
	/**
	 * Enables Service Worker 1-RTT `/_pb` network page bundling (default true).
	 * Set false on static hosts without a `/_pb` endpoint.
	 */
	edgeBundle?: boolean;
	/**
	 * Just call stomp (`justCallStomp()`, experimental): the host may dial
	 * frames, writing each document into a constant call page
	 * (`assets.callPage`) instead of navigating the frame. Only then does
	 * the service worker serve the call page and answer its calls for this
	 * controller; `justCallStomp()` throws without it.
	 */
	dialing?: boolean;
	/**
	 * Called when a proxied page wants a new tab (`window.open`, a link with
	 * `target="_blank"` or a name, a modifier click). The page's `window.open`
	 * then returns null, like a popup blocker. Without it, popups open
	 * natively as bare proxied tabs.
	 */
	onOpen?: (url: string, frame: Frame) => void;
	/** @internal a RemoteController's frame: the extensions' tabs are the host's frames */
	extensionTabs?: HubTabs;
	/**
	 * Called whenever a proxied page reports where it is (load, pushState,
	 * hashchange, title change); the same information arrives as a
	 * `navigate` CustomEvent on the Frame (`event.detail`).
	 */
	onNavigate?: (info: NavigateInfo, frame: Frame) => void;
	/** @internal pages may post open requests; set by the controller frame */
	openTab?: boolean;
	/**
	 * Called once per proxied request with what the service worker saw: real
	 * URL, method, destination, status, time, whether the cache answered (or
	 * had the origin confirm its entry), the size, an error, and the Frame it belongs to when known. Nothing is
	 * built or sent when unset.
	 */
	onRequest?: (info: RequestEvent) => void;
	/** @internal the service worker sends request reports; set by the controller frame */
	requestLog?: boolean;
	/**
	 * The transport's verbose log on the console (src/transport/transportLog.ts):
	 * a `[net]` line for each connection the transport opens to a site, what
	 * it rides there (HTTP/1.1, HTTP/2 over TLS over a Wisp TCP stream,
	 * HTTP/3 over a Wisp UDP stream) and what that Wisp stream rides to the
	 * relay (WebTransport's QUIC stream or datagrams, or the WebSocket), and
	 * each HTTP/3 fallback with its reason. Off by default, when nothing is
	 * built for it; `localStorage['stomp:debug-transport'] = '1'` on the
	 * host's origin turns it on when this is not given. The `[wisp]` notes
	 * (what the wisp connection rides) are on the console either way.
	 */
	debugTransport?: boolean;
	/**
	 * Whether a transport given a wisp URL rides the carrier host's wisp
	 * connection (src/transport/carrierHost.ts): a SharedWorker of the
	 * transport worker's script that keeps the origin's WebTransport session
	 * (or WebSocket) to the relay up across reloads and tabs, so that a
	 * reload and a second tab do not open one again. On by default; false
	 * has each transport open its own, as every start did before.
	 */
	carrierHost?: boolean;
	/** @internal the controller frame hands the transport's notes to its host, which prints them */
	onTransportNote?: (note: TransportNote) => void;
	/**
	 * @internal how the host page was loaded (hostReload.ts), found out by
	 * the host side of a controller frame; null: it was not reloaded
	 */
	hostReload?: HostReload | null;
	/**
	 * Called when a proxied site asks for a permission (geolocation, camera,
	 * microphone, notifications, ...) that the browser already gave the proxy
	 * origin for another site: the browser will not ask the user again, so
	 * the host does. Resolve true to grant it to this site, false to deny it,
	 * null (or throw) when the user closed the prompt. Without it such a
	 * request is dismissed; a site's own first request still gets the
	 * browser's prompt. docs/permissions.md.
	 */
	onPermissionRequest?: (
		request: PermissionRequest,
	) => boolean | null | Promise<boolean | null>;
	/**
	 * Passkeys for proxied sites (docs/passkeys.md), off unless given.
	 * WebAuthn cannot work through a proxy (the browser checks and signs the
	 * proxy's origin), so with this STomp is the passkey provider, as a
	 * password manager is: the service worker keeps a key pair per passkey
	 * (not extractable) in a store no proxied page reaches, bound to the
	 * site's real relying party id, and `onRequest` asks the user about every
	 * one made and every sign-in. Their safety is the inject's containment,
	 * as that of every site's cookies and storage on the proxy origin is.
	 * Without it a proxied page's WebAuthn requests end as they do in a
	 * browser that holds no passkey for the site.
	 */
	passkeys?: PasskeysInit;
	/**
	 * @internal For tests: a proxied page's FedCM request ends without the
	 * random delay Chrome gives a failure before its UI and without the
	 * three seconds it holds a token, as Chrome does under DevTools'
	 * FedCm.enable({ disableRejectionDelay: true })
	 */
	fedcmTesting?: boolean;
	/** @internal the controller frame (a slot's agent) hands a FedCM account chooser to its host's page, which draws it */
	identityRelay?: (
		request: IdentityChooserRequest,
		port: MessagePort,
	) => Promise<number>;
	/** @internal the controller frame hands the Web Store's install and uninstall dialogs to its host's page */
	extensionPromptRelay?: (
		request: ExtensionPromptRequest,
	) => Promise<ExtensionPromptAnswer>;
	/** @internal the controller frame hands every prompt to its host, which asks the user */
	passkeyRelay?: {
		config: PasskeysConfig;
		prompt: (
			request: PasskeyPrompt,
			port: MessagePort,
		) => Promise<PasskeyAnswer | null>;
		/** whether the focus is in the host's frame that shows the document `client` (#passkeyFocused) */
		focused?: (client: string) => Promise<boolean>;
	};
	/**
	 * HTTP cache in the service worker, on by default: it keeps and asks the
	 * origin as Chrome's HTTP cache does (docs/http-cache.md is the measured
	 * table). A response is kept in a Cache API store by its explicit
	 * freshness (max-age, Expires) or, with neither, by the Last-Modified
	 * heuristic (a tenth of its age), and a stale or `no-cache` entry is
	 * confirmed with its validator; a request's cache mode and a reload of
	 * the host's tab are honoured, a 206 is kept as a part, and an entry made
	 * with one set of credentials is confirmed before a request with others
	 * gets it. `clearCache()` drops it. `false` turns it off.
	 */
	cache?: boolean;
	/**
	 * A script the rewriter cannot parse runs as it was (default, like a
	 * browser that does not know the syntax either). `false` makes it fail
	 * with a SyntaxError naming the rewriter error instead, so a broken
	 * rewrite is loud while developing.
	 */
	allowInvalidJs?: boolean;
	/**
	 * The window membrane, on by default. Every proxied site shares the
	 * proxy's one real origin, so the browser never keeps one proxied site
	 * from another's windows: the inject hands a page every window, and every
	 * object of another window's realm, through a proxy that checks on each
	 * use which site that window shows now, and behaves as the browser's
	 * cross-origin window when it is another. `false` turns it off, for a
	 * site it breaks: windows of another site are then restricted only where
	 * the page reads them, and one held while it was of the page's own site
	 * stays the window itself. (The setting reaches every document now; the
	 * membrane it switches is being built, and until it lands both values
	 * behave alike.)
	 */
	membrane?: boolean;
	/**
	 * Emulated service workers, on unless `false` (docs/service-workers.md).
	 * A proxied page's `navigator.serviceWorker` works: its worker script
	 * runs in a dedicated Worker this controller starts (never a real
	 * registration on the proxy origin, which would serve every site), and
	 * the STomp service worker hands it the requests of the pages it
	 * controls, navigations included, so offline pages, caches and fetch
	 * rewriting work. `false` leaves pages without `navigator.serviceWorker`,
	 * which a page can read as a proxy tell.
	 */
	serviceWorkers?: boolean;
	/** @internal ms an emulated service worker may take to say whether it answers a request (tests) */
	serviceWorkerTimeout?: number;
	/** @internal ms every emulated service worker event waits before it reaches the pages (tests) */
	serviceWorkerEventDelay?: number;
	/** @internal ms before the service worker answers a routed request with 504 (tests) */
	fetchTimeout?: number;
	/** @internal ms a navigation with no referrer waits for its document's hint (tests) */
	navigationHintWait?: number;
	/**
	 * Request rules, run in the service worker on the real URL: block, answer
	 * with a status, redirect, or edit request and response headers; the
	 * first matching rule wins. `setRules()` replaces them later.
	 */
	rules?: RequestRule[];
	/**
	 * Per-site shields the controller starts with (the demo's content-blocker
	 * UI, docs/adblock.md): a host-keyed state the host persisted. They travel
	 * to the service worker with the handshake, and `controller.shields` reads
	 * and writes them later. Left out, no host has an entry and STomp behaves as
	 * it would without shields (the blocker on, cookies and HTTPS untouched).
	 */
	shields?: SiteShields[];
	/**
	 * Called after `controller.shields.set(host, ...)` with the host and its new
	 * state, for the host to persist the change (the demo writes localStorage).
	 */
	onShieldsChange?: (host: string, state: SiteShields) => void;
	/**
	 * The served file names, when the host renamed them (see Assets): the
	 * inject bundles the worker names in its shell. A same-origin host
	 * registers the worker itself, so `serviceWorker` only documents its choice.
	 */
	assets?: Assets;
	/**
	 * The global names the rewriter and the inject bundles use (see
	 * HelperNames): a deployment's own, when the host set them. Each must be
	 * an identifier no plain window has; the controller throws a TypeError
	 * otherwise. Defaults: `$s$j`, `$s$L`, `$s$N`, and for `client` a name
	 * the controller mints, which no page is told. A host that sets `client`
	 * publishes it: any page that names the client reaches the real windows
	 * it holds, so leave it unset.
	 */
	names?: Partial<HelperNames>;
	/**
	 * Host code run inside every proxied realm (documents, nested frames,
	 * about:blank children, popups, srcdoc frames; workers with
	 * `hooks.workers`): `hooks.init.pre` before the inject installs its hooks,
	 * `hooks.init.post` after, before the page's first script. Scripts that
	 * travel, not closures: `{ source }` is the text, `{ url }` is fetched
	 * once at construction and its text travels (a redeploy of the file needs
	 * a new controller). Trusted host code with the realm's real globals; see
	 * src/hooks.ts. A bad shape is a TypeError; a URL that cannot be fetched
	 * is a `hookerror` event (and an entry in `hookErrors`), and the
	 * controller serves without that hook.
	 */
	hooks?: InitHooks;
	/**
	 * a host hook threw in a proxied realm (or a hook URL failed); also the
	 * `hookerror` CustomEvent. `frame` is the one showing the page the realm
	 * belongs to (the page's own document or one in a frame nested in it),
	 * null for a hook URL
	 */
	onHookError?: (info: HookErrorInfo, frame: Frame | null) => void;
	/**
	 * The host's own page for a document the proxy failed to produce (the
	 * transport could not reach the origin, the worker's timeout, a routing
	 * error, a blocked rule): a URL on this origin, resolved against the
	 * page. Served under the frame's routed
	 * URL with the failure's status, never cached, with
	 * `globalThis.stompError = { url, status, error, kind }` in its head;
	 * `location.reload()` retries. Without it the built-in pages answer.
	 */
	errorPage?: string;
	/**
	 * The built-in blocker (docs/adblock.md), on by default: EasyList,
	 * EasyPrivacy and uBlock Origin's lists are fetched through the transport
	 * and what they name is blocked, hidden and neutralised, as a content
	 * blocker in the user's browser would; an object names other lists, the
	 * resources, a prebuilt engine or the refresh interval, and `false`
	 * turns it off (nothing of it is fetched then). A blocked request is a
	 * network error to the page, nothing more. Left out, the blocker is best
	 * effort: a host that does not serve `blocker.wasm`, or lists that cannot
	 * be fetched, leave it off with one line on the console, and no page
	 * waits for the lists. `true` and an object are the host asking for it:
	 * the first navigation then waits for the engine (five seconds at most).
	 */
	adblock?: boolean | AdblockOptions;
	/**
	 * Called for each replaceable IAB display ad slot discovered on a top-level
	 * proxied document when `adblock: { mode: 'replace' }` is active. Also
	 * emitted as `'adslot'` CustomEvents on the controller and its Frame.
	 */
	onAdSlot?: (slot: AdSlotHandle, frame: Frame) => void;
	/**
	 * The filter lists to start the blocker with in place of the defaults (the
	 * demo seeds what its Filter Lists editor kept): the same lists
	 * `setAdblockLists` would push, but carried by the first handshake so the
	 * engine is built from them once, not rebuilt after a default build. Ignored
	 * when `adblock` is `false`. `adblockDefaults()` still reports the untouched
	 * default lists, for the editor to show.
	 */
	adblockLists?: (string | AdblockList)[];
	/**
	 * Obfuscate DOM identifiers (`id`, `name`, `class`, `data-*`) and CSS
	 * selectors in the real DOM with a per-session deterministic token mapping
	 * while keeping them transparent to scripts inside proxied documents and
	 * nested frames (including `about:blank` and `srcdoc` SafeFrames). Off by
	 * default; pass `true` to enable.
	 */
	obfuscateDom?: boolean;
	/**
	 * Expose a host-bridge function inside proxied frames so embedded frames
	 * can send structured messages back to the host controller via
	 * `onFrameMessage` / `'framemessage'` without `hooks.init.pre`. Pass `true`
	 * for `window.__stompBridge(payload)` or a custom global property name.
	 */
	frameBridge?: boolean | string;
	/** Called when a proxied frame (top-level or nested) sends a message via `frameBridge`. */
	onFrameMessage?: (data: unknown, frame: Frame | null) => void;
	/**
	 * sandbox flags for proxied frames, default `DEFAULT_SANDBOX`. Same-origin
	 * frames are not a security boundary, but without a sandbox the browser
	 * lets `<a target="_top">`, `<form target="_parent">` and
	 * `window.open(url, '_top')` navigate the host page. `null` disables it.
	 */
	sandbox?: string | null;
	/**
	 * How many Workers the controller starts to rewrite scripts for the
	 * service worker, whose own thread would otherwise rewrite one script at
	 * a time (from `rewriteWorker.js` in `directory`). A large webpack
	 * bundle is shared out among them, a part to each. Default: half the
	 * cores, one to four; `0` starts none. Whenever no worker answers (none
	 * started, one failed to load or crashed, this page closed), the service
	 * worker rewrites the script itself.
	 */
	rewriteWorkers?: number;
	/**
	 * Milliseconds the service worker waits for a rewrite worker's answer
	 * before it rewrites the script itself and stops using that worker.
	 * Default 10000.
	 */
	rewriteTimeout?: number;
	/**
	 * Show every proxied site (its registrable domain) from one of a few
	 * origins, the pool's slots (`{ origins: [...] }`,
	 * src/controller/sitePool.ts, docs/site-pool.md): other ports of this
	 * page's host, say. The browser then gives each slot a process of its
	 * own, so a page and a frame of another site in it are apart as
	 * natively, and a window of a site in another slot is another origin to
	 * the browser itself. A site keeps its slot; with more sites than slots,
	 * some share one, as every site does without a pool. Every slot must
	 * serve `directory` as this page's origin does, with
	 * `Origin-Agent-Cluster: ?1` on everything it answers.
	 *
	 * Used wherever it can work: a page that is not a secure context (where
	 * the browser ignores Origin-Agent-Cluster), and a slot that does not
	 * answer or whose service worker does not start, show their sites from
	 * this page's origin, as without a pool. `false` (or no origins) shows
	 * every site from this page's origin.
	 */
	sitePool?: SitePoolInit | false;
	/** @internal the controller is a slot's agent of a site pool (src/controller/sites.ts) */
	agent?: SiteAgentHooks;
	/**
	 * @internal the site pool's hub is a controller frame (RemoteController,
	 * src/controller/frame.ts): the proxied frames are the host page's, of
	 * this origin
	 */
	siteHost?: string;
	/**
	 * @internal how many windows up from this controller's document the
	 * window is whose frames the proxied frames are: 0 for the host's page
	 * (the default), 1 for a RemoteController's controller frame, whose
	 * siblings they are (./apart.ts)
	 */
	framesUp?: number;
	/**
	 * @internal the service worker said the document `client` is a page
	 * isolated natively shown without isolation (NavigateInfo.isolation): a
	 * RemoteController's controller frame tells the host
	 */
	onIsolationWanted?: (client: string) => void;
	/**
	 * Unified hosts overrides (`hostname -> ip`) or a `UnifiedHostsTable`
	 * shared with `vibeOS` / `holyWisp` for local virtual-host resolution in
	 * `ShadowFrame` fetches.
	 */
	hosts?: Record<string, string> | UnifiedHostsTable;
	/** Alias for `hosts`. */
	localHosts?: Record<string, string> | UnifiedHostsTable;
	/**
	 * Optional in-process HTTP handler for loopback (`127.0.0.1`, `localhost`,
	 * `[::1]`) and unified-hosts targets in `ShadowFrame` fetches. Return a
	 * `Response` to handle the request locally, or `null` to fall through.
	 */
	loopbackHandler?: LoopbackHttpHandler;
	/**
	 * Optional `LoopbackRouter` (or handler function) shared with `vibeOS` or a
	 * host app for routing loopback HTTP requests without leaving the browser.
	 */
	loopbackBridge?: LoopbackRouter | LoopbackHttpHandler;
	/**
	 * Optional `holyWisp` `/_hw/` control API client (or `{ baseUrl, authToken }`
	 * config) used by `syncLocalHosts()` to pull unified hosts entries.
	 */
	holyWispControl?: HolyWispControlClient | HolyWispControlClientOptions;
	/**
	 * When `true` and running inside `stomp-webview` (where `globalThis.__stompNative`
	 * is available), offload `ShadowFrame` HTTP fetches onto the native OS
	 * `pthread` pool via `nativeFetch()`. Defaults to `false` for public web.
	 */
	useNativeBridge?: boolean;
}

/**
 * a RequestInfo with the frame it belongs to: the one showing the page that
 * made the request, whatever in the page did (a document in a nested frame,
 * one on about:srcdoc or about:blank, a worker), once its document reported
 * its client id; null for a client no frame holds (a page's emulated
 * service worker)
 */
export interface RequestEvent extends RequestInfo {
	frame: Frame | null;
}

/** a proxied site's permission request the host is asked about (onPermissionRequest) */
export interface PermissionRequest {
	/** the site: the real origin of the proxied page at the top of the frame */
	origin: string;
	/** the permission, as permissions.query names it (`geolocation`, `camera`, ...) */
	permission: string;
	/** the frame the request came from, when its page reported its client id */
	frame: Frame | null;
	/** the requesting document's service worker client id */
	client?: string;
}

/** a proxied site's passkey ceremony the host is asked about (ControllerInit.passkeys) */
export interface PasskeyRequest extends PasskeyRequestBase {
	/** the frame the request came from, when its page reported its client id */
	frame: Frame | null;
}
/** the passkeys option (see ControllerInit.passkeys) */
export type PasskeysInit = PasskeysInitOf<PasskeyRequest>;

/** the host's view of the cookie jar (see StompController.cookies) */
export interface CookieJar {
	/** the Cookie header value the proxy would send to `url` */
	get(url: string): Promise<string>;
	/** apply Set-Cookie header values as if `url` had sent them */
	set(url: string, setCookie: string | string[]): Promise<void>;
	/** every stored cookie, or those a page of `origin` could receive */
	list(origin?: string): Promise<CookieRecord[]>;
	/** forget every cookie, or those of `origin` */
	clear(origin?: string): Promise<void>;
}

/** the host's view of the service worker's passkeys, over `run` (see StompController.passkeys) */
export function passkeyManager(
	run: (command: PasskeyCommand) => Promise<PasskeyInfo[] | boolean | null>,
): PasskeyManager {
	return {
		list: async (rpId) => {
			const list = await run(
				rpId === undefined ? { op: 'list' } : { op: 'list', rpId },
			);
			return Array.isArray(list) ? list : [];
		},
		delete: async (id) => (await run({ op: 'delete', id })) === true,
		clear: async (rpId) => {
			await run(rpId === undefined ? { op: 'clear' } : { op: 'clear', rpId });
		},
	};
}

/** @internal a CookieJar over a command function */
export function cookieJar(
	run: (command: CookieCommand) => Promise<CookieResult>,
): CookieJar {
	return {
		get: async (url) => String((await run({ op: 'get', url })) ?? ''),
		set: async (url, setCookie) => {
			await run({ op: 'set', url, setCookie });
		},
		list: async (origin) =>
			((await run({ op: 'list', origin })) as CookieRecord[] | undefined) ?? [],
		clear: async (origin) => {
			await run({ op: 'clear', origin });
		},
	};
}

/**
 * @internal The frame of `frames` a message came from: the one whose window
 * is its `source`, or (`nested`) the one showing the page that holds the
 * frame that is, however deep. A proxied page of the host's own origin
 * answers `parent` itself (it believes it is the top, and a frame of another
 * site in it sees a stand-in), so the chain is read with the host's own
 * getter, which no page reached; a window of another origin has only that
 * answer.
 */
export function frameOfSource<F extends { element: HTMLIFrameElement }>(
	frames: F[],
	source: MessageEventSource | null,
): { frame: F; nested: boolean } | null {
	const parentOf = Reflect.getOwnPropertyDescriptor(window, 'parent')?.get;
	let context = source as Window | null;
	// the chain of a frame of ours ends at the host's own window
	for (let depth = 0; context && context !== window; depth++) {
		const found = context;
		const frame = frames.find((frame) => frame.element.contentWindow === found);
		if (frame) return { frame, nested: depth > 0 };
		let parent: Window | null;
		try {
			parent = parentOf
				? (Reflect.apply(parentOf, context, []) as Window | null)
				: context.parent;
		} catch (error) {
			// not a window (a port, a worker)
			return null;
		}
		if (parent === context) return null;
		context = parent;
	}
	return null;
}

/** a navigate report posted by a proxied page, else null */
/** keep `client` in `clients`, the oldest dropped past 64 (NavigateInfo.isolation) */
export function keepClient(clients: Set<string>, client: string) {
	clients.delete(client);
	if (clients.size >= 64) clients.delete(clients.values().next().value!);
	clients.add(client);
}

export function navigateReport(data: unknown): NavigateInfo | null {
	if (typeof data !== 'object' || data === null) return null;
	const info = (data as Record<string, unknown>)[NAVIGATE];
	if (typeof info !== 'object' || info === null) return null;
	const { url, title, canGoBack, canGoForward, icon, client, onionLocation } =
		info as NavigateInfo;
	if (typeof url !== 'string' || typeof title !== 'string') return null;
	let validOnion: string | undefined;
	if (
		typeof onionLocation === 'string' &&
		onionLocation &&
		url.indexOf(':') !== -1 &&
		onionLocation.indexOf(':') !== -1
	) {
		try {
			const pageUrl = new URL(url);
			const parsedOnion = new URL(onionLocation);
			const onionHost = parsedOnion.hostname;
			const pageHost = pageUrl.hostname;
			const pageLen = pageHost.length;
			const onionLen = onionHost.length;
			const pageIsOnion =
				pageLen >= 6 &&
				pageHost.charCodeAt(pageLen - 6) === 46 &&
				pageHost.charCodeAt(pageLen - 5) === 111 &&
				pageHost.charCodeAt(pageLen - 4) === 110 &&
				pageHost.charCodeAt(pageLen - 3) === 105 &&
				pageHost.charCodeAt(pageLen - 2) === 111 &&
				pageHost.charCodeAt(pageLen - 1) === 110;
			const onionIsOnion =
				onionLen > 6 &&
				onionHost.charCodeAt(onionLen - 6) === 46 &&
				onionHost.charCodeAt(onionLen - 5) === 111 &&
				onionHost.charCodeAt(onionLen - 4) === 110 &&
				onionHost.charCodeAt(onionLen - 3) === 105 &&
				onionHost.charCodeAt(onionLen - 2) === 111 &&
				onionHost.charCodeAt(onionLen - 1) === 110;
			if (
				pageUrl.protocol === 'https:' &&
				!pageIsOnion &&
				(parsedOnion.protocol === 'http:' ||
					parsedOnion.protocol === 'https:') &&
				onionIsOnion &&
				!parsedOnion.username &&
				!parsedOnion.password
			) {
				validOnion = parsedOnion.href;
			}
		} catch {
			// invalid URL
		}
	}
	const report: NavigateInfo = {
		url,
		title,
		canGoBack: typeof canGoBack === 'boolean' ? canGoBack : null,
		canGoForward: typeof canGoForward === 'boolean' ? canGoForward : null,
		icon: typeof icon === 'string' ? icon : null,
	};
	if (typeof client === 'string') report.client = client;
	if (validOnion) report.onionLocation = validOnion;
	return report;
}

/** the service worker client id a document in a frame of a proxied page posted, else null */
/** how the browser navigated to the document a navigate report is of (NAVIGATION_TYPE), else null */
export function navigationTypeReport(data: unknown): string | null {
	if (typeof data !== 'object' || data === null) return null;
	const type = (data as Record<string, unknown>)[NAVIGATION_TYPE];
	return typeof type === 'string' ? type : null;
}
/** a top document's load (TAB_LOAD, alone or beside a navigate report), else null */
export function tabLoadReport(data: unknown): TabLoad | null {
	if (typeof data !== 'object' || data === null) return null;
	const load = (data as Record<string, unknown>)[TAB_LOAD];
	if (typeof load !== 'object' || load === null) return null;
	const { ready, how, client } = load as TabLoad;
	if (ready !== 'loading' && ready !== 'interactive' && ready !== 'complete')
		return null;
	const report: TabLoad = {
		ready,
		how: typeof how === 'string' ? how : null,
	};
	if (typeof client === 'string') report.client = client;
	return report;
}
/** where the document a navigate report is of is in its slot's stretch of the frame's history (HISTORY_RUN), else null */
export function historyRunReport(data: unknown): [number, number] | null {
	if (typeof data !== 'object' || data === null) return null;
	const run = (data as Record<string, unknown>)[HISTORY_RUN];
	if (!Array.isArray(run) || run.length !== 2) return null;
	const [index, length] = run as unknown[];
	return Number.isInteger(index) &&
		Number.isInteger(length) &&
		(index as number) >= 0 &&
		(index as number) < (length as number)
		? [index as number, length as number]
		: null;
}
/** a FRAME_MOVED report of a document in a frame of a proxied page (with its client id, when it has one), else null */
export function frameMovedReport(
	data: unknown,
): { client: string | null; entry: ReportedEntry | null } | null {
	if (typeof data !== 'object' || data === null || !(FRAME_MOVED in data))
		return null;
	const client = (data as Record<string, unknown>)[FRAME_MOVED];
	const entry = (data as Record<string, unknown>)[FRAME_ENTRY] as
		Record<string, unknown> | null | undefined;
	return {
		client: typeof client === 'string' ? client : null,
		entry:
			typeof entry?.key === 'string' &&
			typeof entry.id === 'string' &&
			typeof entry.url === 'string'
				? { key: entry.key, id: entry.id, url: entry.url }
				: null,
	};
}
export function clientReport(data: unknown): string | null {
	if (typeof data !== 'object' || data === null) return null;
	const client = (data as Record<string, unknown>)[CLIENT_ID];
	return typeof client === 'string' ? client : null;
}

/** the token of a proxied document that reported its first user activation, else null */
export function activatedReport(data: unknown): string | null {
	if (typeof data !== 'object' || data === null) return null;
	const token = (data as Record<string, unknown>)[ACTIVATED];
	return typeof token === 'string' ? token : null;
}

/** whether a proxied document says the navigation it started was answered with no document (NAVIGATION_STAYED) */
export function stayedReport(data: unknown): boolean {
	return (
		typeof data === 'object' &&
		data !== null &&
		(data as Record<string, unknown>)[NAVIGATION_STAYED] === true
	);
}

/** a hook error report posted by a proxied page, else null */
export function hookErrorReport(data: unknown): HookErrorInfo | null {
	if (typeof data !== 'object' || data === null) return null;
	const info = (data as Record<string, unknown>)[HOOK_ERROR];
	if (typeof info !== 'object' || info === null) return null;
	const { phase, kind, url, message, stack } = info as HookErrorInfo;
	if (
		(phase !== 'pre' && phase !== 'post' && phase !== 'url') ||
		typeof url !== 'string' ||
		typeof message !== 'string'
	)
		return null;
	const result: HookErrorInfo = {
		phase,
		url,
		message,
	};
	if (typeof kind === 'string') result.kind = kind;
	if (typeof stack === 'string') result.stack = stack;
	return result;
}

/** the run of the worker named by a STANDBY_DECLINED message, or null for any other message */
function standbyDeclined(data: unknown): string | null {
	if (typeof data !== 'object' || data === null || !(STANDBY_DECLINED in data))
		return null;
	const declined = (data as Record<string, unknown>)[STANDBY_DECLINED] as {
		instance?: unknown;
	} | null;
	return typeof declined?.instance === 'string' ? declined.instance : '';
}
/** the URL of an open request posted by a proxied page, else null */
export function openRequest(data: unknown): string | null {
	if (typeof data !== 'object' || data === null) return null;
	const url = (data as Record<string, unknown>)[OPEN_TAB];
	return typeof url === 'string' ? url : null;
}

/** this soon after we registered, a "revive" broadcast is checked over the port rather than acted on */
const REVIVE_GUARD_MS = 2000;
/** how long that check waits for the worker to answer */
const REVIVE_PING_MS = 1000;
/**
 * How long a handshake offered for a stopped worker stands with no answer
 * (taken or declined) before a page's wait may withdraw it for another: its
 * message went to a worker that stopped again before it read it
 */
const STANDBY_STALE_MS = 10000;
/**
 * After the worker that has this controller declined an offer, how long no
 * other is made: it was running then, and the keepalive (KEEPALIVE_MS) keeps
 * it running, where Chrome stops a worker nothing reached for 30 s. Only a
 * crash in that time would leave a page's wait unanswered, as before offers.
 * Wall-clock time, so a machine that slept or a tab that was frozen is past it
 */
const DECLINED_HOLD_MS = KEEPALIVE_MS;
/**
 * How long a channel this controller let go of (it shook hands again)
 * stays open at most, answering what is in flight on it: past the worker's
 * own bound for that (DRAIN_MS and RETIRE_GRACE_MS in
 * src/server/serviceWorker.ts), so the worker is what closes it
 */
const LINGER_MS = 70000;
/**
 * how long a service worker of another build gets to update and activate
 * before wait() resolves on the one we have (the new one is adopted when it
 * activates)
 */
const UPDATE_GRACE_MS = 5000;
/** how long after registration.update() to wait for `updatefound` before concluding nothing changed */
const UPDATE_FOUND_MS = 3000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a frame's navigation to `routed` (`reported`, see
 * Frame.#arrival); when a newer service worker takes over (`onHandover`)
 * and, HANDOVER_GRACE_MS later, the frame has neither reported, fired its
 * load event nor changed document (`before`, null for another origin's),
 * the navigation is sent again, once, and the next report (`nextReport`)
 * is waited for. By way of about:blank: Chrome drops a navigation to the
 * URL a frame still on its first document is already on its way to
 * (measured), and the stuck one would go on waiting.
 */
export async function arrival(
	element: HTMLIFrameElement,
	routed: string,
	reported: Promise<void>,
	onHandover: (listener: () => void) => () => void,
	nextReport: () => Promise<void>,
	before: Document | null,
	sent: () => void = () => {},
	/** false once the frame was stopped (Frame.stop): nothing is sent again */
	live: () => boolean = () => true,
): Promise<void> {
	let arrived = false;
	const shown = () => {
		arrived = true;
	};
	element.addEventListener('load', shown);
	const settled = reported.then(shown);
	let handedOver = () => {};
	const handover = new Promise<void>((resolve) => (handedOver = resolve));
	const stop = onHandover(handedOver);
	try {
		await Promise.race([settled, handover]);
		if (!arrived) await Promise.race([settled, sleep(HANDOVER_GRACE_MS)]);
		if (arrived || element.contentDocument !== before || !live())
			return await reported;
		stop();
		const again = nextReport();
		element.src = 'about:blank';
		element.src = routed;
		sent();
		await again;
	} finally {
		stop();
		element.removeEventListener('load', shown);
	}
}

/** how long a document's request report waits for its page to say which frame it is in */
const ATTRIBUTION_WAIT_MS = 3000;
/** the same for a subresource fetched before the page reported (head scripts, styles) */
const SUBRESOURCE_WAIT_MS = 1500;
/** how long the worker holds a frame's stop for a navigation whose request did not come yet (src/server/rewrites.ts) */
const EARLY_STOP_MS = 2000;
/** how long go() and reload() wait for the new document's first report before resolving anyway */
export const NAVIGATION_WAIT_MS = 30000;
/** how long after the frame's load event they wait for a report that may never come (a document nothing injected) */
export const REPORT_GRACE_MS = 1000;
/**
 * How long a frame's navigation that a new service worker's takeover may
 * have lost is given to show itself before it is sent again (see
 * Frame.#arrival)
 */
const HANDOVER_GRACE_MS = 1000;
/** how long register() and the constructor wait for a worker to activate before going on with what there is */
export const REGISTER_WAIT_MS = 30000;

/**
 * What a controller's start waits for before its first handshake, begun by
 * register() while the service worker installs: the wasm modules' and the
 * rewriter library's fetches, and the transport worker's script. Begun by
 * the start itself, once the worker was activated, the fetches went one
 * after another and the transport worker started beside them: 39 ms from
 * activation to the worker's first answer on Chrome 157, where it is 28 ms
 * now (the page's thread is idle through the install). Each is taken once,
 * by its URL (bootFetch, bootWorker); what no start takes is let go after
 * EARLY_KEEP_MS.
 */
const earlyFetches = new Map<string, Promise<Response>>();
/** the transport worker scripts register() started, and whether one failed to */
const earlyWorkers = new Map<string, { worker: Worker; failed: boolean }>();
/** the rewrite worker scripts register() pre-started, keyed by script URL */
const earlyRewriteWorkers = new Map<
	string,
	{ worker: Worker; failed: boolean }[]
>();
const EARLY_KEEP_MS = 30000;
/** `url` fetched, or the early fetch of it register() made */
function bootFetch(url: URL): Promise<Response> {
	const early = earlyFetches.get(url.href);
	if (!early) return fetch(url);
	earlyFetches.delete(url.href);
	return early;
}
/**
 * The transport worker register() started at `url`, unless its script
 * failed (a new one fails where TransportWorker hears why). Nothing posts
 * to the page before the transport's init but the clock's tick, the first
 * KEEPALIVE_MS after the start.
 */
function bootWorker(url: URL): Worker | undefined {
	const early = earlyWorkers.get(url.href);
	if (!early) return undefined;
	earlyWorkers.delete(url.href);
	if (!early.failed) return early.worker;
	early.worker.terminate();
}
/**
 * Claim up to `want` healthy pre-started rewrite workers for `url`, and
 * immediately terminate any failed or surplus workers.
 */
function bootRewriteWorkers(url: URL, want: number): Worker[] {
	const entries = earlyRewriteWorkers.get(url.href);
	if (!entries) return [];
	earlyRewriteWorkers.delete(url.href);
	const out: Worker[] = [];
	for (const entry of entries) {
		if (!entry.failed && out.length < want) {
			out.push(entry.worker);
		} else {
			entry.worker.terminate();
		}
	}
	return out;
}
/** begin what a controller's start in `scope` waits for (see earlyFetches) */
function bootEarly(scope: URL, assets: Assets | undefined, profile = '') {
	// a scope with no worker yet gets one that asks this page whether a
	// waiting page stops it, at its first handshake: measured meanwhile
	navigator.serviceWorker
		.getRegistration(scope.href)
		.then((registration) => {
			if (!registration?.active) measureSyncFreezesEarly();
		})
		.catch(() => {});
	const fetches = [
		coreFile(assets),
		assetFile(assets, 'blocker'),
		libraryFile(assets),
	].map((file) => {
		const url = new URL(file, scope).href;
		const early = fetch(url);
		early.catch(() => {});
		earlyFetches.set(url, early);
		return [url, early] as const;
	});
	const url = profileScriptURL(
		new URL(assetFile(assets, 'transportWorker'), scope),
		profile,
	).href;
	let worker: { worker: Worker; failed: boolean } | undefined;
	try {
		worker = { worker: new Worker(url), failed: false };
		const started = worker;
		started.worker.addEventListener('error', () => (started.failed = true));
		earlyWorkers.set(url, started);
	} catch (error) {
		// the start makes its own, and says why it cannot
	}
	const rewriteUrl = new URL(assetFile(assets, 'rewriteWorker'), scope).href;
	const rewriteCount = capRewriteWorkers(defaultRewriteWorkers());
	const preRewrite: { worker: Worker; failed: boolean }[] = [];
	if (rewriteCount > 0) {
		for (let i = 0; i < rewriteCount; i++) {
			try {
				const started = { worker: new Worker(rewriteUrl), failed: false };
				started.worker.addEventListener('error', () => (started.failed = true));
				preRewrite.push(started);
			} catch {
				// controller constructor will spawn its own and warn
				break;
			}
		}
		if (preRewrite.length) {
			const existing = earlyRewriteWorkers.get(rewriteUrl);
			if (existing) existing.push(...preRewrite);
			else earlyRewriteWorkers.set(rewriteUrl, [...preRewrite]);
		}
	}
	setTimeout(() => {
		for (const [url, early] of fetches)
			if (earlyFetches.get(url) === early) earlyFetches.delete(url);
		if (worker && earlyWorkers.get(url) === worker) {
			earlyWorkers.delete(url);
			worker.worker.terminate();
		}
		if (preRewrite.length) {
			const entries = earlyRewriteWorkers.get(rewriteUrl);
			if (entries) {
				const preSet = preRewrite.length > 4 ? new Set(preRewrite) : null;
				const remaining = entries.filter((entry) => {
					const matched = preSet
						? preSet.has(entry)
						: preRewrite.includes(entry);
					if (!matched) return true;
					entry.worker.terminate();
					return false;
				});
				if (remaining.length) earlyRewriteWorkers.set(rewriteUrl, remaining);
				else earlyRewriteWorkers.delete(rewriteUrl);
			}
		}
	}, EARLY_KEEP_MS);
}
function isDocumentDestination(destination: string): boolean {
	return (
		destination === 'document' ||
		destination === 'iframe' ||
		destination === 'frame' ||
		destination === 'embed' ||
		destination === 'object'
	);
}
function isRedirectStatus(status: number): boolean {
	return (
		status === 301 ||
		status === 302 ||
		status === 303 ||
		status === 307 ||
		status === 308
	);
}

/** resolves once the worker is activated; rejects when it becomes redundant */
export function activated(worker: ServiceWorker): Promise<ServiceWorker> {
	if (worker.state === 'activated') return Promise.resolve(worker);
	return new Promise((resolve, reject) => {
		worker.addEventListener('statechange', () => {
			if (worker.state === 'activated') resolve(worker);
			else if (worker.state === 'redundant')
				reject(new Error('Service worker became redundant'));
		});
	});
}

/**
 * The error for a page without `navigator.serviceWorker`: a browser hides
 * it in a page that is not a secure context (plain http off localhost),
 * which is the common case and the one to name
 */
function noServiceWorkers(): Error {
	return new Error(
		globalThis.isSecureContext === false
			? `Service workers need a secure context, and ${location.origin} is not one: serve this page over HTTPS, or from localhost while you develop.`
			: 'Your browser does not support service workers.',
	);
}

export interface DirectTransportInit {
	/** URL of `transportWorker.js` (e.g. `/vendor/rt/tw.<stamp>.js`) */
	worker: string | URL;
	/** Transport descriptor (same shape as `StompController` `transport`, including `http3`, `webTransport`, `transparentDomains`) */
	transport: TransportDescriptor;
	/** Optional callback for WebTransport / WebSocket carrier updates */
	onCarrier?: (info: CarrierInfo) => void;
	/** Optional callback for transport log notes */
	onNote?: (note: TransportNote) => void;
	/** Enable verbose transport logging inside the worker */
	debugTransport?: boolean;
}

export interface DirectTransport extends ProxyTransport {
	/** Terminate the dedicated transport worker and close its RPC channel */
	dispose(): void;
}

/**
 * Start a standalone dedicated `transportWorker.js` with zero Service Worker
 * registration and return a `ProxyTransport` (backed by `RemoteTransport`)
 * suitable for `createDirectLoader({ transport })`. Supports off-main-thread
 * Epoxy TLS, WebTransport/HTTP3, and `0xE5` `transparentDomains`.
 */
export async function createDirectTransport(
	init: DirectTransportInit,
): Promise<DirectTransport> {
	const workerUrl = new URL(init.worker, location.href);
	const tw = new TransportWorker(
		workerUrl,
		async (_url, headers) => headers,
		() => {},
		undefined,
		init.onCarrier,
		init.onNote,
	);
	if (init.debugTransport) tw.debugTransport(true);
	const descriptor = resolvedModule(
		init.transport,
		new URL('./', workerUrl).href,
	);
	try {
		await tw.init(descriptor);
	} catch (err) {
		tw.terminate();
		throw err;
	}
	const port = tw.serve();
	const remote = new RemoteTransport(port) as unknown as DirectTransport;
	await remote.init();
	remote.dispose = () => {
		try {
			tw.goodbye();
		} catch {
			// ignore
		}
		try {
			port.close();
		} catch {
			// ignore
		}
		try {
			tw.terminate();
		} catch {
			// ignore
		}
	};
	return remote;
}

export type { StaleInfo };
/** the build this controller bundle came from (version plus commit, or the package version); `controller.build` carries it too */
export { BUILD } from '../version';
export type { Assets } from '../config';
export { DEFAULT_ASSETS } from '../config';
export {
	maskAdblockSnapshot,
	maskAdblockSnapshotSync,
	SNAPSHOT_MASK_PREFIX,
	SNAPSHOT_MASK_XOR,
	unmaskAdblockSnapshot,
};
export type { HelperNames } from '../helperNames';
export type {
	HookContext,
	HookErrorInfo,
	HookScript,
	InitHooks,
} from '../hooks';
export { DEFAULT_NAMES } from '../helperNames';
export { DEFAULT_AD_RENDER_MODE, DEFAULT_RENDER_MODE };
export type { RenderMode };
export type {
	RequestRule,
	RequestRuleAction,
	RequestRuleMatch,
} from '../transport/messages';

function defaultDirectory(): URL {
	const script =
		typeof document !== 'undefined' &&
		(document.currentScript as HTMLScriptElement | null);
	return new URL('.', script && script.src ? script.src : location.href);
}

/** a TransportDescriptor rather than a ProxyTransport, StompController or MessagePort */
function isTransportDescriptor(
	transport:
		ProxyTransport | TransportDescriptor | StompController | MessagePort,
): transport is TransportDescriptor {
	return (
		typeof transport === 'object' &&
		transport !== null &&
		!(transport instanceof StompController) &&
		!(typeof MessagePort === 'function' && transport instanceof MessagePort) &&
		typeof (transport as TransportDescriptor).module === 'string'
	);
}

interface SharedTransportHandle {
	servePort(
		port: MessagePort,
		decorate?: DecorateHandshake,
		admit?: AdmitSession,
	): void;
	serve(): MessagePort;
	setTransport(
		descriptor: TransportDescriptor,
		transfer?: Transferable[],
	): Promise<void>;
}

/** the descriptor with its module URL resolved against this page (the worker would resolve it against its own) */
function resolvedModule(
	descriptor: TransportDescriptor,
	baseDir?: string,
): TransportDescriptor {
	const rawMod =
		descriptor.module === 'holywisp'
			? new URL('holywisp.mjs', baseDir ?? location.href).href
			: new URL(descriptor.module, location.href).href;
	const next: TransportDescriptor = { ...descriptor, module: rawMod };
	if (descriptor.fallbackModule)
		next.fallbackModule = new URL(
			descriptor.fallbackModule,
			location.href,
		).href;
	return resolveHttp3(next, location.href);
}

/** import a descriptor's module in this page and construct it */
function importTransport(
	descriptor: TransportDescriptor,
	baseDir?: string,
): Promise<ProxyTransport> {
	return constructTransport(resolvedModule(descriptor, baseDir));
}

/**
 * A transport that fails every request with `error`: what a controller holds
 * while its transport is still loading, or when neither the worker nor the
 * page could import the module. Requests then fail at once (the worker's
 * error page) rather than hang, and `setTransport()` repairs the controller.
 */
function failingTransport(error: unknown): ProxyTransport {
	const message = error instanceof Error ? error.message : String(error);
	return {
		ready: true,
		async init() {},
		async request() {
			throw new Error(`Stomp: no transport (${message})`);
		},
		connect(
			_url,
			_protocols,
			_headers,
			_onopen,
			_onmessage,
			_onclose,
			onerror,
		) {
			onerror(`Stomp: no transport (${message})`);
			return [() => {}, () => {}];
		},
	};
}

/**
 * Owns the transport and registers itself with the service worker.
 * Proxied content lives in frames created by `createFrame()`.
 */
function routedOrigin(routed: string): string {
	if (routed.length > 0 && routed.charCodeAt(0) === 47) {
		const c1 = routed.length > 1 ? routed.charCodeAt(1) : 0;
		if (c1 !== 47 && c1 !== 92) return location.origin;
	}
	return fastCanonicalOrigin(routed) ?? new URL(routed, location.href).origin;
}

/**
 * Events: `stale` (detail: StaleInfo) when the handshake met a service worker
 * of another build that could not be replaced in time, `rebind` (detail:
 * `{ build }`) when a later handshake agrees again, `transporthost`
 * (detail: `{ host: 'page', error }`) when the transport worker could not
 * host a descriptor and the page took over, and `carrier` (detail:
 * CarrierInfo, also `carrier`) each time a descriptor's transport given a
 * wisp URL is up on what its wisp connection rides.
 */
export class StompController extends EventTarget {
	config: Config;
	/**
	 * set while the service worker serving this controller is another build
	 * than the controller (a deploy the browser has not finished installing,
	 * or a page that loaded before a deploy: `newer` says which); null once
	 * the builds agree
	 */
	stale: StaleInfo | null = null;
	/** the directory the host gave: the service worker's scope and the asset base (`config.scope`) */
	directory: URL;
	/**
	 * this controller's id; its address is `config.directory` (`directory` +
	 * id + `/`). Empty, as the address is, until the controller that was
	 * given none has the one it keeps (before `wait()` resolves)
	 */
	id: string;
	/** the build this controller bundle came from (STOMP_BUILD: version plus commit, or the package version); the worker's build is `config.build`, and `stale` says when the two differ */
	readonly build: string = BUILD;
	/** Default viewport rendering mode (`'shadow'` by default, or `'iframe'`). */
	readonly renderMode: RenderMode;
	/** True when constructed with `serviceWorker: false` / `directOnly: true` (no SW). */
	readonly directOnly: boolean;
	/** Whether `ShadowFrame` fetches may offload onto `globalThis.__stompNative`. */
	readonly useNativeBridge: boolean;
	/** Unified hosts table for local virtual-host and loopback resolution. */
	readonly localHosts: UnifiedHostsTable;
	/** Optional loopback HTTP request handler for local listeners. */
	loopbackHandler: LoopbackHttpHandler | null = null;
	/** Optional shared LoopbackRouter registry. */
	loopbackRouter: LoopbackRouter | null = null;
	/** Optional holyWisp `/_hw/` control API client. */
	holyWispControl: HolyWispControlClient | null = null;
	#abort = new AbortController();
	#directCookies = new Map<string, CookieRecord>();
	#directCookieCreated = new Map<string, number>();
	#directCookiesDb: IDBDatabase | null = null;
	#directCookiesReady: Promise<void> | null = null;
	#shadowLocalStorage = new Map<string, Map<string, string>>();
	#shadowLocalStorageLoaded = false;
	#shadowPool: WorkerPool | null = null;
	#shadowFrames: ShadowFrame[] = [];
	#quickLoad = false;
	#edgeBundle = true;
	#shadowContainers = new WeakMap<ShadowFrame, Element>();
	#shadowSchemeObserver: MutationObserver | null = null;
	#shadowSchemeMql: MediaQueryList | null = null;
	#shadowSchemeListener: (() => void) | null = null;
	#codec: GenericCodec | null = null;
	#codecPromise: Promise<void> | null = null;
	#wispUrl?: string;
	get shadowFrames(): ShadowFrame[] {
		return this.#shadowFrames;
	}
	/** the service worker; unset until a registration given as a promise comes (ControllerInit.serviceworker) */
	serviceworker!: ServiceWorker;
	/**
	 * The transport the proxy uses. With a worker-hosted descriptor this is a
	 * RemoteTransport over a port the worker serves (so a host can still probe
	 * `controller.transport.request()` from its console); otherwise the
	 * instance the host gave or the page imported.
	 */
	transport: ProxyTransport;
	/**
	 * Where the transport runs: `worker` for a descriptor hosted in the
	 * transport worker, `page` for an instance, a descriptor with
	 * `host: 'page'`, or a descriptor the worker could not host (then a
	 * `transporthost` event said so). `setTransport()` takes a descriptor for
	 * the one and an instance for the other.
	 */
	transportHost: 'worker' | 'page';
	/**
	 * What the transport's wisp connection rides, WebTransport or its
	 * WebSocket, once a descriptor's transport given a wisp URL chose (with
	 * `webTransport`) or opened its WebSocket (without: `why` is `off`); a
	 * `carrier` event each time, a revived transport too. Null before, and
	 * for an instance or a transport given no wisp URL. The host's alone: no
	 * proxied page is told.
	 */
	carrier: CarrierInfo | null = null;
	#frames: Frame[] = watchedList([], () => this.#tabFeed?.changed());
	/** the host's frames (createFrame adds one); the extensions see them as tabs */
	get frames(): Frame[] {
		return this.#frames;
	}
	set frames(list: Frame[]) {
		this.#frames = watchedList(list, () => this.#tabFeed?.changed());
		this.#tabsChanged();
	}
	/** the extensions' tabs' feed (framesAsTabs): what this page's frames did */
	#tabFeed: FramesAsTabs<Frame> | null = null;
	#tabsQueued = false;
	#tabsChanged() {
		if (this.#tabsQueued) return;
		this.#tabsQueued = true;
		queueMicrotask(() => {
			this.#tabsQueued = false;
			this.#tabFeed?.changed();
		});
	}
	/**
	 * The host's browser window as its frames' documents see it
	 * (./geometry.ts), kept on this window and every slot's agent's
	 */
	#geometry = new GeometryWatch(
		() => this.frames.map((frame) => frame.element),
		(geometry) => this.shareGeometry(geometry),
	);
	isReady = false;
	#closed = false;
	#clock?: TransportWorker;
	#clockTimer?: ReturnType<typeof setInterval>;
	#worker?: TransportWorker | BrokeredTransport | SharedTransportHandle;
	/** prints a note of the transport's (the host's console), or hands it to the host that does */
	#note: (note: TransportNote) => void;
	/** the verbose mode (ControllerInit.debugTransport) */
	#debugTransport: boolean;
	/** ControllerInit.carrierHost */
	#sharesCarrier: boolean;
	#rewriteWorkers?: RewriteWorkers | BrokeredPool;
	/** the site pool's hub (ControllerInit.sitePool) */
	#sites?: SiteHub;
	#rewriteTimeout: number;
	/** the bytes of the wasm modules loaded for `rewriter: 'wasm'`, once they are; every handshake carries them */
	#modules: Record<string, ArrayBuffer> | null = null;
	/**
	 * The blocker's module compiled here and kept, never run on this
	 * thread. The service worker compiles the handshake's bytes again on
	 * every start, and V8 finds the code it compiled for the same bytes in
	 * its process while any thread still holds a module of them. Nothing
	 * else held the blocker's: a worker that Chrome stopped and started
	 * again compiled the 944 functions its first navigation called (18.4 to
	 * 21.8 ms, measured on Chrome 157), and with this page holding it, it
	 * compiles none. A worker's first start finds none compiled either, so
	 * a rewrite worker runs this module once on a small engine
	 * (src/blocker/warm.ts): the worker's first engine load and questions
	 * then compile some 120 functions (2.3 ms) where they compiled 939 (22
	 * ms, Chrome 159). (V8's code cache does not stand in for it: it keeps
	 * only the functions that ran hot, and a compileStreaming of the
	 * blocker from the HTTP cache in the service worker consumed one and
	 * compiled the same 939, measured the same way.)
	 */
	#blockerHeld?: WebAssembly.Module;
	/** the same modules compiled, for the threads and pages of this agent cluster (none without `rewriter: 'wasm'`) */
	#compiled: Promise<Record<string, WebAssembly.Module>> | null = null;
	/** why a module did not load or compile, by its name (what #rewriterReady says) */
	#moduleFailures: Record<string, unknown> = {};
	/** settles once the modules' bytes are in (#modules) */
	#loaded: Promise<unknown>;
	/** settles once the transport exists where it is hosted; the handshake waits for it */
	#hostReady: Promise<void>;
	/** settles once the transport is hosted where it will stay (`suggest()` waits for it) */
	#transportUp: Promise<void>;
	/** every hook error so far (a hook that threw, a hook URL that failed), newest last; also `hookerror` events */
	readonly hookErrors: HookErrorInfo[] = [];
	#init: ControllerInit;
	/** the service worker clients the pages reported, by frame, and those nobody spoke for */
	#clients = new ClientFrames<Frame>(
		() => this.frames,
		(clients) => this.goneClients(clients),
	);
	/** @internal how many clients are kept with a frame, and how many without (tests) */
	get clientCounts(): { clients: number; silent: number } {
		return this.#clients.sizes;
	}
	#onRequest?: (info: RequestEvent) => void;
	#sandbox: string | null;
	#port?: MessagePort;
	#rpc?: RpcHelper<Controllerbound, SWbound>;
	/** the pages' emulated service workers this controller hosts, by the worker's id for them */
	#serviceWorkers = new Map<string, Worker>();
	/** active top-level documents' private adblock/ad-replace channels, by frame */
	#adblockPorts = new Map<Frame, MessagePort>();
	/** lazy SW-backed blocker RPC for Worker/Shadow frames */
	#shadowBlocker: RemoteBlocker | null = null;
	#shadowBlockerPort: MessagePort | null = null;
	/** lazy in-window blocker engine for directOnly (Worker) mode */
	#directBlocker: Blocker | null = null;
	#shadowBlockerWarmTimer: ReturnType<typeof setTimeout> | null = null;
	/** true when host explicitly runs in Remote worker mode (server-side adblock) */
	#remoteMode = false;
	/** active non-remote ShadowFrames that rely on browser-side adblock */
	#localShadowFrames = 0;
	#shadowCacheManifest = new ClientCacheManifest(2048);
	#shadowManifestReady: Promise<void> | null = null;
	#hotWebSockets = new Map<
		string,
		{
			sendFn: (data: string | ArrayBuffer | Blob) => void;
			closeFn: (code: number, reason: string) => void;
			open: boolean;
			openProtocol: string;
			openExtensions: string;
			buffered: Array<string | ArrayBuffer | Blob | Uint8Array>;
			closed: boolean;
			closeCode: number;
			closeReason: string;
			error: string | null;
			onopen?: (protocol: string, extensions: string) => void;
			onmessage?: (data: string | ArrayBuffer | Blob | Uint8Array) => void;
			onclose?: (code: number, reason: string) => void;
			onerror?: (message: string) => void;
			timer: ReturnType<typeof setTimeout> | null;
		}
	>();
	/** bounded in-memory static subresource cache for Shadow/Worker mode */
	#shadowMemCache = new Map<
		string,
		{ res: WorkerBinaryFetchResult; expiresAt: number; bytes: number }
	>();
	#shadowMemCacheBytes = 0;
	/** in-flight GET deduplication so prefetch and live nav share one request */
	#shadowInflight = new Map<string, Promise<WorkerBinaryFetchResult>>();
	/** lazy persistent CacheStorage handle for static Shadow/Worker assets */
	#shadowDiskCachePromise: Promise<Cache | null> | null = null;
	/** single-use short-TTL HTML prefetch cache populated by homepage prewarm/hover */
	#shadowPrefetchHtml = new Map<
		string,
		{ html: string; url: string; status: number; expiresAt: number }
	>();
	#stopServing?: () => void;
	/** settles when the service worker answered the handshake under way; a new one for every handshake after the first */
	#ready: Promise<void>;
	/** how the host page was loaded, until the worker has been told (hostReload.ts) */
	#hostReload: Promise<HostReload | undefined> | null = null;
	/**
	 * the same once known, and when: a site pool's agents tell their slots'
	 * workers as this one told its own (the page the host shows again is a
	 * slot's when its site is shown from one)
	 */
	#hostReloaded: { mode: HostReload; at: number } | null = null;
	#readyResolve!: () => void;
	#readyReject!: (error: Error) => void;
	#readySettled = false;
	private lastHandshake = 0;
	/** a handshake is on its way and the worker has not said it took it (hello) */
	#awaiting = false;
	/** the run of the worker that took our handshake (ReviveMessage.instance) */
	#instance: string | undefined;
	#takenWaiters = new Set<() => void>();
	/**
	 * this instance's name in each of its handshakes
	 * (ControllerInitMessage.token): the worker tells it shaking hands again
	 * from another controller taking its address
	 */
	#token = bytesToHex(crypto.getRandomValues(new Uint8Array(12)));
	/** a handshake offered to a worker that may have stopped (see #standIn) */
	#standby?: { port: MessagePort; at: number; stopServing?: () => void };
	/** the run of the worker that last declined an offer, and when */
	#declined?: { instance: string; at: number };
	/** a build mismatch is being healed: the next ready answer must agree */
	#healing = false;
	#rules: RequestRule[];
	/**
	 * Per-site shields (docs/adblock.md): `controller.shields` reads and writes
	 * them, each change pushes the whole set to the worker, and they travel with
	 * every handshake as the rules do. Built in the constructor
	 */
	#shields!: Shields;
	/**
	 * The per-session farbling seed for the anti-fingerprint surfaces, kept in
	 * the host origin's storage so a site's noise is stable across reloads, tabs
	 * and worker restarts (src/controller/id.ts fingerprintSeed). Sent to the
	 * worker with the shields; the worker mixes it with each document's eTLD+1.
	 */
	readonly #fpSeed: number;
	/** the profile whose stores this controller's pages use (ControllerInit.profile) */
	readonly profile: string;
	/** the hub of the extensions (docs/extensions.md): backgrounds, actions, tabs */
	#extensionHub!: ExtensionHub;
	/**
	 * Chrome extensions (docs/extensions.md): install, list, enable, remove
	 * and update them, and show their toolbar buttons, popups and options
	 */
	readonly extensions!: Extensions;
	/** @internal direct-mode (no SW) installed Chrome Web Store extensions */
	#directExtensions = new Map<string, ExtensionInfo>();
	#directExtensionsLoaded = false;
	#pendingDirectInstalls = new Map<
		string,
		{
			id: string;
			name: string;
			version: string;
			description: string;
			iconUrl: string | null;
			permissions: string[];
			hostPermissions: string[];
			manifest: Manifest;
			isTheme: boolean;
		}
	>();
	/** each frame's tab id, as the extensions see it */
	#tabIds = new WeakMap<Frame, number>();
	#nextTab = 1;
	#activeTab: Frame | null = null;
	/** the tab the host shows (extensions: tabs.query({ active: true })) */
	get activeTab(): Frame | null {
		return this.#activeTab;
	}
	set activeTab(frame: Frame | null) {
		this.#activeTab = frame;
		this.#tabsChanged();
	}
	/** the blocker's lists in force, while it is on (docs/adblock.md); its module is `#modules.blocker` */
	#adblock: AdblockInit | null = null;
	/**
	 * the blocker's default lists, kept untouched when `setAdblockLists` changes
	 * the lists in force, so `adblockDefaults()` can show the editor what the
	 * defaults are. Null when the host turned the blocker off
	 */
	#adblockBase: AdblockInit | null = null;
	/**
	 * the served file names `init.assets` falls back to (the dist names), for
	 * a classic-script host that names a file itself, such as a service worker
	 * it registers without `register()` or the omnibox module (`omnibox`)
	 */
	static readonly DEFAULT_ASSETS: Readonly<Required<Assets>> = DEFAULT_ASSETS;
	/** just call stomp (./justCallStomp.ts), for a classic-script host */
	static readonly justCallStomp = justCallStomp;
	/** standalone direct transport helper for classic-script hosts (avoids importing controller.mjs) */
	static readonly createDirectTransport = createDirectTransport;
	/**
	 * Delete every store of a profile on this origin (src/controller/profiles.ts):
	 * its service worker, databases, caches, keys and directories. For a
	 * profile no controller has open: the demo's Tor mode forgets its profile
	 * when its last tab is gone, and before its first tab starts.
	 */
	static readonly forgetProfile = forgetProfile;
	/**
	 * The query of a profile's service worker script, for a host that
	 * registers `serviceWorker.js` itself: `?profile=<id>&worker=<name>`, a
	 * name that forgetProfile changes so the profile's next worker is a new
	 * one ('' for the default profile)
	 */
	static readonly profileWorker = profileWorker;
	/**
	 * Register the STomp service worker served from `directory` (the
	 * constructor's default when omitted: the directory of the current script)
	 * and resolve once it is activated. The registration goes straight into
	 * `serviceworker` of the constructor.
	 */
	static async register(
		directory?: urlLike,
		options: {
			/** the served file names, when the host renamed them */
			assets?: Assets;
			/** passed to `navigator.serviceWorker.register`; `none` by default */
			updateViaCache?: ServiceWorkerUpdateViaCache;
			/** the profile whose stores the worker keeps (ControllerInit.profile) */
			profile?: string;
			/** how long to wait for the requested script to activate (ms); default REGISTER_WAIT_MS */
			timeoutMs?: number;
		} | null = {},
	): Promise<ServiceWorkerRegistration> {
		if (!('serviceWorker' in navigator)) throw noServiceWorkers();
		const opts = options ?? {};
		const scope = isUrlLike(directory)
			? new URL(directory, location.href)
			: defaultDirectory();
		const profile = checkProfile(opts.profile);
		bootEarly(scope, opts.assets, profile);
		const scriptPath = serviceWorkerScript(scope, opts.assets, profile);
		const targetScript = new URL(scriptPath, location.href).href;
		const registration = await navigator.serviceWorker.register(scriptPath, {
			scope: scope.href,
			updateViaCache: opts.updateViaCache ?? 'none',
		});
		const waitMs =
			typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
				? opts.timeoutMs
				: REGISTER_WAIT_MS;
		// When upgrading to a new stamped SW (sw.<stamp>.js), registration.active
		// may still be the old worker while the new one is installing/waiting (or
		// arriving via updatefound). Wait for the target script to activate
		// without ever calling unregister() while installing/waiting.
		const waitTarget = async (): Promise<void> => {
			if (
				registration.active?.scriptURL === targetScript &&
				!registration.installing &&
				!registration.waiting
			)
				return;
			const pending =
				(registration.installing?.scriptURL === targetScript
					? registration.installing
					: null) ||
				(registration.waiting?.scriptURL === targetScript
					? registration.waiting
					: null) ||
				registration.installing ||
				registration.waiting;
			if (pending) {
				await activated(pending);
				return;
			}
			if (registration.active?.scriptURL === targetScript) return;
			// Old worker is still active and updatefound has not fired yet
			await new Promise<void>((resolve) => {
				const onFound = () => {
					const incoming = registration.installing;
					if (!incoming) return;
					if (incoming.scriptURL && incoming.scriptURL !== targetScript) return;
					registration.removeEventListener('updatefound', onFound);
					activated(incoming).then(
						() => resolve(),
						() => resolve(),
					);
				};
				registration.addEventListener('updatefound', onFound);
				// Re-check in case installing/active flipped before listener attached
				const now = registration.installing || registration.waiting;
				if (now) {
					registration.removeEventListener('updatefound', onFound);
					activated(now).then(
						() => resolve(),
						() => resolve(),
					);
				} else if (registration.active?.scriptURL === targetScript) {
					registration.removeEventListener('updatefound', onFound);
					resolve();
				}
			});
		};
		// a worker stuck in installing must not hang the host: the controller
		// then speaks to what the registration has (never-block, as for a
		// build mismatch)
		await Promise.race([waitTarget().catch(() => {}), sleep(waitMs)]);
		return registration;
	}
	/**
	 * Unregister any STomp Service Worker registered for `directory` (or its
	 * sub-scopes) so it is completely dismantled when switching to zero-SW
	 * Worker mode. Resolves `true` if at least one registration was removed.
	 */
	static async unregisterServiceWorker(directory?: urlLike): Promise<boolean> {
		if (!('serviceWorker' in navigator)) return false;
		const scope = isUrlLike(directory)
			? new URL(directory, location.href)
			: defaultDirectory();
		const sw = navigator.serviceWorker;
		const matching: ServiceWorkerRegistration[] = [];
		if (typeof sw.getRegistrations === 'function') {
			const regs = await sw.getRegistrations().catch(() => []);
			for (const reg of regs) {
				if (reg.scope === scope.href || reg.scope.startsWith(scope.href)) {
					matching.push(reg);
				}
			}
		} else if (typeof sw.getRegistration === 'function') {
			const reg = await sw.getRegistration(scope.href).catch(() => undefined);
			if (
				reg &&
				(reg.scope === scope.href || reg.scope.startsWith(scope.href))
			) {
				matching.push(reg);
			}
		}
		if (!matching.length) return false;
		const results = await Promise.all(
			matching.map((reg) => reg.unregister().catch(() => false)),
		);
		return results.some(Boolean);
	}
	/** the registration the host gave, when it did */
	#registration?: ServiceWorkerRegistration;
	constructor(init: ControllerInit) {
		super();
		this.#init = init;
		this.renderMode = init.renderMode ?? DEFAULT_RENDER_MODE;
		this.#quickLoad = init.quickLoad === true;
		this.#edgeBundle = init.edgeBundle !== false;
		const directOnly =
			init.serviceWorker === false ||
			init.directOnly === true ||
			init.serviceworker === false ||
			init.serviceworker === null;
		this.directOnly = directOnly;
		this.#remoteMode = init.remoteMode === true;
		this.useNativeBridge = Boolean(init.useNativeBridge);
		const hostsInput = init.localHosts ?? init.hosts;
		if (hostsInput instanceof UnifiedHostsTable) {
			this.localHosts = hostsInput;
		} else {
			this.localHosts = new UnifiedHostsTable();
			if (hostsInput && typeof hostsInput === 'object') {
				this.localHosts.replaceSource('vibeos', hostsInput);
			}
		}
		if (init.loopbackHandler) {
			this.loopbackHandler = init.loopbackHandler;
		}
		if (init.loopbackBridge instanceof LoopbackRouter) {
			this.loopbackRouter = init.loopbackBridge;
		} else if (
			typeof init.loopbackBridge === 'function' &&
			!this.loopbackHandler
		) {
			this.loopbackHandler = init.loopbackBridge;
		}
		if (init.holyWispControl instanceof HolyWispControlClient) {
			this.holyWispControl = init.holyWispControl;
		} else if (
			init.holyWispControl &&
			typeof init.holyWispControl === 'object' &&
			typeof init.holyWispControl.baseUrl === 'string'
		) {
			this.holyWispControl = new HolyWispControlClient(init.holyWispControl);
		}
		// before any store is named: every one of this page's is the profile's
		this.profile = useProfile(init.profile);
		this.#fpSeed = fingerprintSeed();
		// before anything async: a bad name is a programming error
		const globalNames = Object.getOwnPropertyNames(globalThis);
		validateNames(init.names, globalNames);
		if (init.userAgent !== undefined) userAgentIdentity(init.userAgent);
		validateHooks(init.hooks);
		if (!directOnly && !('serviceWorker' in navigator))
			throw noServiceWorkers();
		// a step of a frame's history taken with location.replace is a
		// history step all the same (history.ts)
		if (!directOnly) {
			tellSteps((url) => this.#call('historyStep', url));
			// and a hard reload is the worker's to carry out past its caches
			tellHardReloads((url) => this.#call('hardReload', url));
		}

		const takeWorker = (given: ServiceWorker | ServiceWorkerRegistration) => {
			// Playwright's serviceWorkers: "block" makes register() resolve
			// undefined rather than reject. That is not a worker: wait()
			// reports it, and speak() is not called with nothing to read.
			// Any object passes: offline.html's stand-in for the worker
			// (demo/offline/host.mjs) is neither class, and is the worker there
			if (!given || typeof given !== 'object')
				throw new TypeError(
					'StompController.register() resolved without a service worker registration',
				);
			if (given instanceof ServiceWorkerRegistration) {
				this.#registration = given;
				// a worker still installing asks at its first handshake (bootEarly)
				if (!given.active) measureSyncFreezesEarly();
				this.serviceworker =
					given.active ||
					given.waiting ||
					given.installing ||
					(null as unknown as ServiceWorker);
			} else this.serviceworker = given;
			// a worker of another profile would keep this one's pages in its
			// stores (it refuses the handshake too)
			if (this.serviceworker?.scriptURL) {
				const sUrl = this.serviceworker.scriptURL;
				const q = sUrl.indexOf('?');
				let search = '';
				if (q !== -1) {
					const h = sUrl.indexOf('#', q);
					const end = h === -1 ? sUrl.length : h;
					if (end > q + 1) search = sUrl.slice(q, end);
				}
				if (profileOfScript(search) !== this.profile)
					throw new Error(
						`The service worker is not of profile ${JSON.stringify(this.profile)}: register serviceWorker.js${this.profile ? `?profile=${this.profile}` : ''}`,
					);
			}
		};
		// register()'s promise, unawaited: what follows starts while the
		// worker installs, and the first handshake waits for it (#hostReady)
		const givenWorker = init.serviceworker;
		const registered: Promise<void> | null = directOnly
			? null
			: typeof (givenWorker as { then?: unknown } | undefined)?.then ===
				  'function'
				? Promise.resolve(
						givenWorker as PromiseLike<ServiceWorkerRegistration>,
					).then(takeWorker)
				: null;
		registered?.catch(() => {});
		if (!directOnly && !registered)
			takeWorker(givenWorker as ServiceWorker | ServiceWorkerRegistration);
		const given = init.transport;
		if (init.agent) {
			// a slot's agent serves its transport through the hub's
			this.transportHost = 'worker';
			this.#worker = init.agent.worker;
			init.agent.worker.bind(this.#handshakeHeaders, this.#admitSession);
			init.agent.keepAlive = this.#keepAlive;
			this.transport = new RemoteTransport(init.agent.worker.serve());
		} else if (given instanceof StompController) {
			// share the parent controller's transport worker and Wisp session
			// without spawning a second worker or transport wasm instance
			this.transportHost = given.transportHost;
			this.#wispUrl = given.#wispUrl;
			const shared: SharedTransportHandle = {
				servePort: (port, decorate, admit) =>
					given.serveSharedPort(
						port,
						decorate ?? this.#handshakeHeaders,
						admit ?? this.#admitSession,
					),
				serve: () => {
					const channel = new MessageChannel();
					shared.servePort(channel.port2);
					return channel.port1;
				},
				setTransport: () => {
					throw new Error(
						'Stomp: this controller shares its transport from another controller; call setTransport() on the parent controller',
					);
				},
			};
			this.#worker = shared;
			this.transport = new RemoteTransport(shared.serve());
		} else if (
			typeof MessagePort === 'function' &&
			given instanceof MessagePort
		) {
			this.transportHost = 'page';
			this.transport = new RemoteTransport(given);
		} else if (isTransportDescriptor(given)) {
			this.transportHost =
				(given.host ?? 'worker') === 'page' ? 'page' : 'worker';
			const firstOpt = given.options?.[0] as { wisp?: unknown } | undefined;
			if (typeof firstOpt?.wisp === 'string' && firstOpt.wisp) {
				this.#wispUrl = firstOpt.wisp;
			}
			this.transport = failingTransport('the transport is still loading');
		} else {
			this.transportHost = 'page';
			this.transport = given as ProxyTransport;
		}
		// a transport in this page announces its carrier here, and tells
		// its notes (the worker's come over its channel)
		watchCarrier((info) => {
			if (this.transportHost === 'page') this.#carrierChosen(info);
		});
		this.#note = init.onTransportNote ?? printNote;
		this.#debugTransport = init.debugTransport ?? debugTransportStored();
		this.#sharesCarrier = init.carrierHost !== false;
		if (this.#debugTransport) transportLog.on = true;
		watchTransportNotes((note) => {
			if (this.transportHost === 'page') this.#note(note);
		});
		this.#sandbox = init.sandbox === undefined ? DEFAULT_SANDBOX : init.sandbox;
		const rawRewriteWorkers = init.rewriteWorkers;
		const rewriteWorkers = capRewriteWorkers(
			rawRewriteWorkers !== undefined && Number.isFinite(rawRewriteWorkers)
				? Math.max(0, Math.floor(rawRewriteWorkers))
				: defaultRewriteWorkers(),
		);
		const rawRewriteTimeout = init.rewriteTimeout;
		this.#rewriteTimeout =
			rawRewriteTimeout !== undefined && Number.isFinite(rawRewriteTimeout)
				? Math.min(120000, Math.max(50, rawRewriteTimeout))
				: DEFAULT_REWRITE_TIMEOUT_MS;
		this.#onRequest = init.onRequest;
		this.#rules = init.rules ?? [];
		// each change pushes the whole set to the worker (fire and forget: it is
		// resent with the handshake); the host persists it from onShieldsChange
		this.#shields = createShields((list) => {
			this.#call('shields', { list, seed: this.#fpSeed }).catch(() => {});
			this.#sites?.apply('shields', list);
		}, init.onShieldsChange);
		if (init.shields?.length) this.#shields.replace(init.shields);
		this.#extensionHub = new ExtensionHub({
			channel: () => this.config.directory,
			scope: () => this.config.scope,
			command: (command) => this.#call('extensions', command),
			route: (url) => this.route(url),
			container: () => document.body ?? document.documentElement,
			sandbox: this.#sandbox,
			tabs: init.extensionTabs ?? this.#extensionTabs(),
			notify: (change) => {
				this.extensions.changed(change);
				this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
			},
		});
		const hub = this.#extensionHub;
		(this as { extensions: Extensions }).extensions = new Extensions({
			command: async (command) => {
				if (this.directOnly) {
					return this.#directExtensionCommand(command);
				}
				await hub.ready;
				return hub.command(command);
			},
			actionState: (id, tabId) =>
				this.directOnly
					? Promise.resolve(null as never)
					: hub.actionState(id, tabId),
			actions: (tabId) =>
				this.directOnly ? Promise.resolve([]) : hub.actions(tabId),
			click: (id, tabId) =>
				this.directOnly
					? Promise.resolve(undefined as never)
					: hub.click(id, tabId),
			toolbar: (call, args) =>
				this.directOnly
					? Promise.resolve((call === 'commands' ? [] : undefined) as never)
					: hub.toolbarCall(call, args),
			dispatch: async (id, name, args) =>
				this.directOnly ? undefined : hub.dispatch(id, name, args),
			menus: async (id) => (this.directOnly ? [] : hub.menus(id)),
			expectPopup: async (id, tabId, url) =>
				this.directOnly ? undefined : hub.expectPopup(id, tabId, url),
			route: (url) => this.route(url),
			sandbox: this.#sandbox,
			activeTab: () => {
				const frame = this.activeTab ?? this.frames[0];
				return frame ? this.tabIdOf(frame) : null;
			},
		});
		this.directory = isUrlLike(init.directory)
			? new URL(init.directory, location.href)
			: defaultDirectory();

		if (this.directory.origin !== location.origin)
			throw new Error('Stomp directory must be same-origin');
		// a host's own id is the address at once; without one the address is
		// the id this controller keeps, which it has before its first
		// handshake (#hostReady): until then there is none, and nothing that
		// needs one (a route, a frame, a report to the worker) happens. An
		// empty id is none: what a host read off `id` too early and passed
		// back
		this.id = init.id ? controllerId(init.id) : '';
		let errorPage: string | undefined;
		if (init.errorPage !== undefined) {
			const page = new URL(init.errorPage, location.href);
			if (page.origin !== location.origin)
				throw new Error('Stomp errorPage must be same-origin');
			errorPage = `${page.pathname}${page.search}`;
		}

		// passkeys: the frame's host asks the user (the relay), or this page does
		const passkeys: PasskeysConfig | undefined =
			init.passkeyRelay?.config ??
			(init.passkeys
				? {
						uv: init.passkeys.userVerification === true,
						testing: init.passkeys.testing === true,
					}
				: undefined);

		const cfg: Config = {
			codec: init.codec ?? 'xor',
			// the address: the scope plus the id, so controllers of one scope
			// are told apart in the worker; the assets stay at the scope
			directory: this.id ? `${this.directory.pathname}${this.id}/` : '',
			scope: this.directory.pathname,
			// the rewriter is wasm-only (the core module); every thread uses it
			rewriter: 'wasm',
			// the client's name is this controller's own unless the host chose
			// one: a page that could name it would reach the real windows it
			// holds (see mintClientName). The others are the host origin's own
			// (keptHelperNames), so a STomp this one proxies does not meet them
			names: {
				...keptHelperNames(globalNames),
				...init.names,
				client: init.names?.client ?? mintClientName(globalNames),
			},
		};
		if (init.userAgent !== undefined) cfg.userAgent = init.userAgent;
		if (this.profile) cfg.profile = this.profile;
		if (init.frameAncestors) cfg.frameAncestors = init.frameAncestors;
		if (init.dialing === true) cfg.dialing = true;
		if (init.onOpen || init.openTab) cfg.openTab = true;
		// the host's page sent COOP same-origin and an embedder policy (in
		// origin-isolation mode this is the controller's frame, which the
		// host's page lets be isolated): proxied frames can be isolated here
		if (globalThis.crossOriginIsolated === true || init.agent?.isolated)
			cfg.isolated = true;
		if (init.cache === false) cfg.cache = false;
		if (init.onRequest || init.requestLog) cfg.requestLog = true;
		if (init.allowInvalidJs === false) cfg.allowInvalidJs = false;
		if (init.membrane === false) cfg.membrane = false;
		if (passkeys) cfg.passkeys = passkeys;
		if (init.fedcmTesting === true) cfg.fedcmTesting = true;
		if (init.serviceWorkers === false) cfg.serviceWorkers = false;
		if (init.serviceWorkerTimeout)
			cfg.serviceWorkerTimeout = init.serviceWorkerTimeout;
		if (init.serviceWorkerEventDelay)
			cfg.serviceWorkerEventDelay = init.serviceWorkerEventDelay;
		if (init.fetchTimeout) cfg.fetchTimeout = init.fetchTimeout;
		if (init.navigationHintWait)
			cfg.navigationHintWait = init.navigationHintWait;
		if (init.assets) cfg.assets = init.assets;
		if (init.adblock !== false) cfg.adblock = true;
		if (init.obfuscateDom === true) cfg.obfuscateDom = mintObfuscateKey();
		if (init.frameBridge === true) cfg.frameBridge = '__stompBridge';
		else if (typeof init.frameBridge === 'string' && init.frameBridge)
			cfg.frameBridge = init.frameBridge;
		if (errorPage) cfg.errorPage = errorPage;
		// a slot's agent: its pages know the hub and its message token
		if (init.agent) cfg.sites = init.agent.sites;
		// the hub of a site pool (as below): its slots are the proxy's own
		// origins (a slot's agent knows them from `sites`)
		if (
			init.sitePool &&
			init.sitePool.origins?.length &&
			!init.agent &&
			globalThis.isSecureContext === true
		)
			cfg.slotOrigins = poolOrigins(init.sitePool, location.origin);
		this.config = cfg;

		if (directOnly) {
			// Zero-SW direct-transport fast path: start ONLY the off-main-thread
			// TransportWorker (or provided ProxyTransport) without compiling
			// core.wasm / blocker.wasm, warming rewriterLib.js, spawning
			// RewriteWorkers, measuring sync freezes, opening SW channels, or
			// starting keepalive timers.
			if (!this.id) {
				this.id = crypto.randomUUID().slice(0, 8);
				this.config.directory = `${this.directory.pathname}${this.id}/`;
			}
			this.#adblock = resolveAdblockOptions(
				init.adblock,
				new URL(assetName(init.assets, 'adblockResources'), this.directory)
					.href,
				new URL(
					`${assetName(init.assets, 'adblockSnapshot')}?${ADBLOCK_SNAPSHOT}`,
					this.directory,
				).href,
			);
			this.#adblockBase = this.#adblock;
			if (this.#adblock && init.adblockLists)
				this.#adblock = withAdblockLists(this.#adblock, init.adblockLists);
			if (!this.#adblock) delete this.config.adblock;
			this.#loaded = Promise.resolve({});
			const transportReady: Promise<void> = !isTransportDescriptor(given)
				? Promise.resolve()
				: this.transportHost === 'worker'
					? this.#startWorker(given)
					: this.#importInPage(given);
			this.#transportUp = transportReady.catch(() => {});
			this.#hostReady = transportReady.then(() => {
				if (this.transportHost === 'worker') this.config.workerTransport = true;
				else delete this.config.workerTransport;
			});
			this.#ready = new Promise((resolve, reject) => {
				this.#readyResolve = resolve;
				this.#readyReject = reject;
			});
			this.#ready.catch(() => {});
			this.#hostReady.then(
				() => {
					if (this.#closed) return;
					this.isReady = true;
					this.#readyResolve();
					this.dispatchEvent(new Event('ready'));
				},
				(error) => {
					console.error(error);
					this.#readyReject(
						error instanceof Error ? error : new Error(`${error}`),
					);
				},
			);
			window.addEventListener(
				'pageshow',
				(event) => {
					if (!event.persisted) return;
					if (this.#worker instanceof TransportWorker)
						this.#worker.connectionLost();
					else connectionLost(this.transport);
				},
				{ signal: this.#abort.signal },
			);
			window.addEventListener(
				'pagehide',
				(event) => {
					if (event.persisted) return;
					if (this.#worker instanceof TransportWorker) this.#worker.goodbye();
				},
				{ signal: this.#abort.signal },
			);
			return;
		}

		const rewriteUrl = new URL(
			assetFile(this.config.assets, 'rewriteWorker'),
			this.directory,
		);
		const earlyRewrite = bootRewriteWorkers(
			rewriteUrl,
			init.agent ? 0 : rewriteWorkers,
		);
		if (init.agent) this.#rewriteWorkers = init.agent.pool;
		else if (rewriteWorkers > 0)
			this.#rewriteWorkers = new RewriteWorkers(
				rewriteUrl,
				rewriteWorkers,
				earlyRewrite,
			);
		// the rewriter is the wasm core, always: the controller compiles it
		// once and hands it to the rewrite workers (compiled) and the service
		// worker (as bytes it compiles itself), and the first handshake waits
		// for it (#rewriterReady), so no thread rewrites a script before it
		// holds the module
		// A slot's agent has no rewrite workers of its own: it only loads the
		// bytes, for its worker, and compiles them the first time a thread of
		// its agent cluster asks (#compiledNow), which a spare slot's
		// (SiteHub.warm) may never do
		this.#loaded = directOnly
			? Promise.resolve()
			: init.agent
				? this.#compileModules(WASM_ASSETS, false)
				: (this.#compiled = this.#compileModules(WASM_ASSETS));

		// a described transport is started where it is hosted before the first
		// handshake; a failure there never leaves the controller dead
		// the hooks' text must be in the config before the first handshake
		const hooksReady = resolveHooks(init.hooks, location.href).then(
			({ hooks, errors }) => {
				if (hooks) this.config.hooks = hooks;
				for (const error of errors) this.#reportHookError(error, null);
			},
		);
		// the blocker's module is one more of the wasm modules, loaded like
		// them, and the first handshake waits for it: the service worker
		// builds the engine once it holds the module. A module that cannot be
		// had leaves the blocker off (and the config says so to every document)
		// the default resources are the directory's own file
		// (init.assets.adblockResources), which the service worker reads from
		// this origin rather than through the transport, and so is the engine
		// snapshot a worker with no engine stored serves while it fetches the
		// default lists (init.assets.adblockSnapshot, asked for by its hash)
		this.#adblock = resolveAdblockOptions(
			init.adblock,
			new URL(assetName(init.assets, 'adblockResources'), this.directory).href,
			new URL(
				`${assetName(init.assets, 'adblockSnapshot')}?${ADBLOCK_SNAPSHOT}`,
				this.directory,
			).href,
		);
		// the default lists are kept for adblockDefaults(); the lists in force
		// start as the host's seed (the demo's kept editor state) or the defaults
		this.#adblockBase = this.#adblock;
		if (this.#adblock && init.adblockLists)
			this.#adblock = withAdblockLists(this.#adblock, init.adblockLists);
		// a slot's agent: the slot's worker asks the hub's engine, and needs
		// no module of its own
		const adblockReady: Promise<void> =
			!this.#adblock || init.agent
				? Promise.resolve()
				: this.#compileModules(['blocker']).then(() => {
						if (this.#modules?.blocker) return;
						this.#adblock = null;
						delete this.config.adblock;
					});
		const transportReady: Promise<void> =
			init.agent || !isTransportDescriptor(given)
				? Promise.resolve()
				: this.transportHost === 'worker'
					? this.#startWorker(given)
					: this.#importInPage(given);
		this.#transportUp = transportReady.catch(() => {});
		// the transport is hosted where it will stay (a worker that failed has
		// fallen back to the page by now, and setTransport keeps the host)
		// before the first handshake hands the config to any frame
		const idReady: Promise<void> = this.id
			? Promise.resolve()
			: keptControllerId().then((id) => {
					this.id = id;
					this.config.directory = `${this.directory.pathname}${id}/`;
				});
		// the rewriter is the wasm core module, so the first handshake waits
		// for it to load and compile here: a host that does not serve it is
		// told here, not by a page that cannot rewrite, and no thread is handed
		// a script to rewrite before it holds the module (the rewrite workers
		// are adopted before the service worker's handshake sends them a port,
		// the service worker compiles the bytes it is handed, and a page's
		// library compiles them synchronously if a rewrite beats the module)
		const rewriterReady = this.#rewriterReady();
		rewriterReady.then(() => this.#warmBundle()).catch(() => {});
		this.#hostReady = Promise.all([
			hooksReady,
			transportReady,
			idReady,
			adblockReady,
			rewriterReady,
			registered,
		]).then(() => {
			if (this.#closed) return;
			if (this.transportHost === 'worker') this.config.workerTransport = true;
			else delete this.config.workerTransport;
			if (!this.#worker) this.#startClock();
			// a page of ours waits for the worker inside one of its tasks (the
			// event names the address, which exists from here on)
			window.addEventListener(
				`${SW_KICK}${this.config.directory}`,
				() => this.#standIn(),
				{ signal: this.#abort.signal },
			);
		});

		// the host's own input gives its proxied documents no activation of
		// their own (./hostActivation.ts); aborted on controller close/dispose
		{
			const clientName = helperNames(this.config).client;
			let walked = -Infinity;
			const tellHostInput = (event: Event) => {
				if (!event.isTrusted) return;
				const type = event.type;
				if (type === 'keydown') {
					const key = (event as KeyboardEvent).key;
					if (
						key === 'Escape' ||
						key === 'Shift' ||
						key === 'Control' ||
						key === 'Alt' ||
						key === 'Meta' ||
						key === 'AltGraph' ||
						key === 'CapsLock' ||
						key === 'Fn'
					)
						return;
				}
				if (
					(type === 'pointerdown' &&
						(event as PointerEvent).pointerType !== 'mouse') ||
					(type === 'pointerup' &&
						(event as PointerEvent).pointerType === 'mouse')
				)
					return;
				const now = Date.now();
				if (now - walked < 100) return;
				walked = now;
				markHostInput(window, clientName, now);
				if (this.#apart)
					void this.#apart.then((agent) => agent?.hostInput(now));
			};
			for (const type of [
				'keydown',
				'mousedown',
				'pointerdown',
				'pointerup',
				'touchend',
			])
				window.addEventListener(type, tellHostInput, {
					capture: true,
					signal: this.#abort.signal,
				});
		}
		// the site pool, where the browser keeps its slots apart: only a
		// secure context's Origin-Agent-Cluster is heard
		if (
			init.sitePool &&
			init.sitePool.origins?.length &&
			!init.agent &&
			globalThis.isSecureContext === true
		)
			this.#sites = new SiteHub(
				{
					init,
					// the page whose frames show the sites: this one, or the host
					// page of the controller frame this controller runs in
					top: init.siteHost ?? location.origin,
					framesUp: init.siteHost ? 2 : 1,
					directory: this.directory,
					// by the hash of their bytes, as the workers (assetFile)
					frameFile: assetFile(this.config.assets, 'controllerFrame'),
					scriptFile: assetFile(this.config.assets, 'siteFrameScript'),
					codecKey: () => this.#call('codecKey', undefined),
					agentOptions: async () => {
						await this.#ready;
						return this.#agentOptions();
					},
					poolSize: () =>
						this.#rewriteWorkers instanceof RewriteWorkers
							? this.#rewriteWorkers.size
							: 0,
					serve: (port, decorate) => {
						if (this.#worker && 'serveDecorated' in this.#worker)
							this.#worker.serveDecorated(port, decorate);
						else {
							// the transport in this page: the handshake headers are
							// still the site's, asked over its port
							const asked = decorateOver(decorate);
							serveTransport(
								port,
								() => this.transport,
								asked.decorate,
								asked.admit,
							);
						}
					},
					jar: (port) => {
						if (this.#worker && 'serveJar' in this.#worker)
							this.#worker.serveJar(port);
						else serveJar(port);
					},
					blocker: (port) => {
						// the slots' workers build no engine: this page's worker's
						// answers theirs
						this.#ready.then(
							() =>
								this.serviceworker.postMessage(
									{
										[BLOCKER_SERVE]: {
											directory: this.config.directory,
										} satisfies BlockerServeMessage,
									},
									[port],
								),
							() => port.close(),
						);
					},
					extensions: (port) => {
						// nor keep extensions: this page's worker answers what
						// their documents' content scripts ask of them
						this.#ready.then(
							() =>
								this.serviceworker.postMessage(
									{
										[EXTENSIONS_SERVE]: {
											directory: this.config.directory,
										} satisfies ExtensionsServeMessage,
									},
									[port],
								),
							() => port.close(),
						);
					},
					// and their extension contexts' messages cross through this
					// page's hub (the agent relays its origin's channels)
					extensionBus: (port) => this.#extensionHub.bridge(port),
					rewritePorts: (ports) => {
						if (this.#rewriteWorkers instanceof RewriteWorkers)
							this.#rewriteWorkers.servePorts(ports);
					},
					arrive: (arrival) => this.siteArrive(arrival),
					request: (info) => this.#reportRequest(info),
					stayed: (routed) => this.#navigationStayed(routed),
					permission: (info) => this.#askPermission(info),
					passkeys: () => this.config.passkeys,
					passkeyPrompt: (request, port) => this.#passkeyPrompt(request, port),
					passkeyFocused: (client) => this.#passkeyFocused(client),
					identityChooser: (request, port) =>
						this.#identityChooser(request, port),
					setTransport: (descriptor) =>
						this.setTransport(descriptor as TransportDescriptor),
				},
				poolOrigins(init.sitePool, location.origin),
			);

		window.addEventListener(
			'message',
			(event) => {
				// only our own frames: same origin as this page, or (the site
				// pool) of a slot's origin
				if (event.origin !== location.origin && !this.#sites?.has(event.origin))
					return;
				const found = frameOfSource(this.frames, event.source);
				// Handle frameBridge before the `found` / `nested` guards so nested
				// iframes (including cross-controller ad frames mounted inside another
				// controller's slot) still reach their owning controller via directory.
				if (
					typeof event.data === 'object' &&
					event.data !== null &&
					FRAME_BRIDGE in event.data
				) {
					const envelope = (
						event.data as Record<
							string,
							{ directory?: unknown; data?: unknown }
						>
					)[FRAME_BRIDGE];
					if (
						envelope &&
						typeof envelope === 'object' &&
						envelope.directory === this.config.directory
					) {
						const bridgeFrame = found?.frame ?? null;
						init.onFrameMessage?.(envelope.data, bridgeFrame);
						this.dispatchEvent(
							new CustomEvent('framemessage', {
								detail: { data: envelope.data, frame: bridgeFrame },
							}),
						);
						bridgeFrame?.dispatchEvent(
							new CustomEvent('framemessage', { detail: envelope.data }),
						);
					}
					return;
				}
				if (!found) return;
				const { frame, nested } = found;
				// a document of the frame got a user activation: read it now
				const activated = activatedReport(event.data);
				if (activated !== null) {
					const apart = this.#sites ? null : frame.apartPath();
					if (this.#sites) frame.siteActivated(activated, nested);
					else if (apart) this.apartActivated(apart, activated, nested);
					else noteActivation(frame.historyWindow(), activated, nested);
					return;
				}
				// the navigation the frame's document started was answered with
				// no document (a 204, a download): its load is over
				if (stayedReport(event.data)) {
					if (!nested) frame.stayedAt(null);
					return;
				}
				// a document in a frame of the page tells the real top which client
				// it is (its requests are this frame's), when its history moved and
				// that a hook of the host's threw in it, as the page does; nothing
				// else is taken from it (where the frame is, and what it opens, is
				// its page's to say)
				if (nested) {
					const client = clientReport(event.data);
					const moved = frameMovedReport(event.data);
					const id = client ?? moved?.client;
					if (id) this.#clients.attribute(id, frame);
					// (the frame's window says which frame it is: the extensions' frame ids)
					if (client && event.source)
						this.#tabFeed?.sameWindow(event.source, client);
					// a frame in the page that navigated is a step of the frame's
					// history (a tab's Back steps it first): the buttons follow
					// (the site pool: once the agent of the frame's slot heard)
					if (moved && this.#sites)
						frame.siteNested(event.source as Window, moved.entry);
					const apart = moved && !this.#sites && frame.apartPath();
					if (apart) void frame.apartChanged(apart);
					const changed =
						moved && !this.#sites && !apart && frame.historyChanged();
					if (changed) this.frameNavigated(changed, frame);
					const thrown = client || moved ? null : hookErrorReport(event.data);
					if (thrown) this.#reportHookError(thrown, frame);
					return;
				}
				const navigate = navigateReport(event.data);
				const load = tabLoadReport(event.data);
				if (!navigate && load) {
					this.#tabFeed?.loaded(frame, load);
					return;
				}
				if (navigate) {
					if (navigate.client) {
						this.#clients.attribute(navigate.client, frame);
						this.#extensionHub.place(navigate.client, this.tabIdOf(frame));
					}
					this.#tabFeed?.navigated(frame, navigate, load);
					// (the controller's word, never the page's: navigateReport takes
					// no such field from it)
					if (navigate.client && this.#isolationWanted.has(navigate.client))
						navigate.isolation = 'wanted';
					// the site pool: reported once the agent of the document's slot
					// took it (the frame's buttons are its history's)
					if (this.#sites)
						frame.siteReport(
							event.origin,
							navigate,
							navigationTypeReport(event.data),
							() => {
								frame.report(navigate);
								this.frameNavigated(navigate, frame);
							},
							historyRunReport(event.data),
						);
					else {
						if (!nested) frame.reportedFrom(event.source as Window);
						frame.report(navigate);
						this.frameNavigated(navigate, frame);
					}
					return;
				}
				const url = openRequest(event.data);
				if (url !== null) {
					// (the next tab is this one's: its openerTabId)
					if (init.onOpen) this.#tabFeed?.opening(frame, url);
					init.onOpen?.(url, frame);
					this.dispatchEvent(
						new CustomEvent('open', { detail: { url, frame } }),
					);
					return;
				}
				const hookError = hookErrorReport(event.data);
				if (hookError) {
					this.#reportHookError(hookError, frame);
					return;
				}
				if (
					typeof event.data === 'object' &&
					event.data !== null &&
					ADBLOCK_PORT in event.data &&
					event.ports[0]
				) {
					const prev = this.#adblockPorts.get(frame);
					try {
						prev?.close();
					} catch {
						// ignore
					}
					const port = event.ports[0];
					this.#adblockPorts.set(frame, port);
					const payload = (
						event.data as Record<string, { url?: unknown } | null>
					)[ADBLOCK_PORT];
					const docUrl =
						typeof payload?.url === 'string' ? payload.url : (frame.url ?? '');
					const frameIdx = this.frames.indexOf(frame);
					const frameId = frameIdx >= 0 ? `frame-${frameIdx}` : 'frame';
					const pendingEnsureFrames = new Map<
						string,
						(el: HTMLIFrameElement | null) => void
					>();
					const clearEnsureFrames = () => {
						for (const resolve of pendingEnsureFrames.values()) resolve(null);
						pendingEnsureFrames.clear();
					};
					port.onmessage = (msgEvent) => {
						const msg = msgEvent.data as {
							type?: string;
							hidden?: boolean;
							slotId?: string;
							key?: string;
							ok?: boolean;
							kind?: AdSlotKind;
							width?: number;
							height?: number;
							source?: 'cosmetic' | 'shim';
						} | null;
						if (!msg) return;
						if (msg.type === 'close') {
							clearEnsureFrames();
							port.onmessage = null;
							try {
								port.close();
							} catch {
								// ignore
							}
							if (this.#adblockPorts.get(frame) === port)
								this.#adblockPorts.delete(frame);
							return;
						}
						if (
							msg.type === 'ensureFrameResult' &&
							typeof msg.key === 'string'
						) {
							const finish = pendingEnsureFrames.get(msg.key);
							if (finish && !msg.ok) {
								pendingEnsureFrames.delete(msg.key);
								finish(null);
							}
							return;
						}
						if (msg.type === 'visibility') {
							const hidden = Boolean(msg.hidden);
							this.dispatchEvent(
								new CustomEvent('advisibility', { detail: { hidden, frame } }),
							);
							frame.dispatchEvent(
								new CustomEvent('advisibility', { detail: { hidden } }),
							);
							return;
						}
						if (
							msg.type !== 'slot' ||
							typeof msg.slotId !== 'string' ||
							typeof msg.kind !== 'string' ||
							typeof msg.width !== 'number' ||
							typeof msg.height !== 'number'
						)
							return;
						const slotId = msg.slotId;
						const handle: AdSlotHandle = {
							slotId,
							frameId,
							url: docUrl,
							kind: msg.kind,
							width: msg.width,
							height: msg.height,
							source: msg.source === 'shim' ? 'shim' : 'cosmetic',
							mount: (slotUrl, options) => {
								try {
									port.postMessage({
										type: 'mount',
										slotId,
										url: slotUrl,
										options,
									});
								} catch {
									// adblock port already closed
								}
							},
							ensureFrame: (options) =>
								new Promise<HTMLIFrameElement | null>((resolve) => {
									const key = `__adFrame_${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
									let settled = false;
									const cleanup = () => {
										pendingEnsureFrames.delete(key);
										clearTimeout(timer);
										try {
											delete (globalThis as Record<string, unknown>)[key];
										} catch {
											// ignore
										}
									};
									const finish = (el: HTMLIFrameElement | null) => {
										if (settled) return;
										settled = true;
										cleanup();
										resolve(el);
									};
									const timer = setTimeout(() => finish(null), 5000);
									pendingEnsureFrames.set(key, finish);
									Reflect.defineProperty(globalThis, key, {
										value: (el: HTMLIFrameElement) => finish(el),
										configurable: true,
										enumerable: false,
									});
									try {
										port.postMessage({
											type: 'ensureFrame',
											slotId,
											key,
											options,
										});
									} catch {
										finish(null);
									}
								}),
							ensureShadowHost: (options) =>
								new Promise<HTMLElement | null>((resolve) => {
									const key = `__adShadow_${bytesToHex(crypto.getRandomValues(new Uint8Array(16)))}`;
									let settled = false;
									const cleanup = () => {
										pendingEnsureFrames.delete(key);
										clearTimeout(timer);
										try {
											delete (globalThis as Record<string, unknown>)[key];
										} catch {
											// ignore
										}
									};
									const finish = (el: HTMLElement | null) => {
										if (settled) return;
										settled = true;
										cleanup();
										resolve(el);
									};
									const timer = setTimeout(() => finish(null), 5000);
									pendingEnsureFrames.set(
										key,
										finish as (el: HTMLIFrameElement | null) => void,
									);
									Reflect.defineProperty(globalThis, key, {
										value: (el: HTMLElement) => finish(el),
										configurable: true,
										enumerable: false,
									});
									try {
										port.postMessage({
											type: 'ensureShadowHost',
											slotId,
											key,
											options,
										});
									} catch {
										finish(null);
									}
								}),
							reveal: () => {
								try {
									port.postMessage({ type: 'reveal', slotId });
								} catch {
									// adblock port already closed
								}
							},
							collapse: () => {
								try {
									port.postMessage({ type: 'collapse', slotId });
								} catch {
									// adblock port already closed
								}
							},
						};
						init.onAdSlot?.(handle, frame);
						this.dispatchEvent(new CustomEvent('adslot', { detail: handle }));
						frame.dispatchEvent(new CustomEvent('adslot', { detail: handle }));
					};
				}
			},
			{ signal: this.#abort.signal },
		);

		this.#ready = new Promise((resolve, reject) => {
			this.#readyResolve = resolve;
			this.#readyReject = reject;
		});
		// a controller that cannot start says so once, whether or not the
		// host waits for it
		this.#ready.catch(() => {});
		// the site pool's spare agent, once this controller is up
		if (this.#sites) this.#ready.then(() => this.#sites?.warm());
		this.#hostReady.catch((error) => {
			console.error(error);
			this.#readyReject(error instanceof Error ? error : new Error(`${error}`));
		});
		// a controller that cannot start lists no extensions: what waits for
		// the hub's first list fails with it
		this.#ready.catch((error) => this.#extensionHub.fail(error));
		this.#hostReload =
			init.hostReload === undefined
				? hostReload()
				: Promise.resolve(init.hostReload ?? undefined);
		this.#hostReload.then((mode) => {
			if (mode) this.#hostReloaded = { mode, at: Date.now() };
		});

		// Our worker (re)started and asks its controllers to shake hands again.
		// A revive before the first handshake is nothing to act on (that
		// handshake is pending; our worker's own startup broadcast lands here
		// while a transport worker is still importing its module). The host
		// page is often controlled by the host's own service worker (an app
		// with a root worker): only a revive from one of our workers counts,
		// and only a controller of ours is adopted; a foreign worker in
		// control changes nothing about which worker we talk to (the
		// controllerchange handler below applies the same test).
		navigator.serviceWorker.addEventListener(
			'message',
			async (event) => {
				if (
					typeof event.data !== 'object' ||
					event.data === null ||
					!(SW_REVIVE in event.data) ||
					!this.lastHandshake
				)
					return;
				const source = event.source;
				if (!(source instanceof ServiceWorker) || !this.#ours(source)) return;
				// The revive names the run of the worker it is from, and so did
				// the worker that took our handshake (hello): the same one knows us
				// already (its revive goes out to everyone a moment after it
				// starts, our handshake may be what started it), any other is a
				// worker that knows nobody. A handshake still on its way is given
				// a moment to be taken first. Nothing is asked over the port: a
				// stopped worker's port says nothing, and waiting out its silence
				// was a second on top of the first thing a host did after two
				// stops in a row
				const revive = event.data[SW_REVIVE] as ReviveMessage | null;
				const instance =
					typeof revive?.instance === 'string' ? revive.instance : null;
				if (instance !== null) {
					if (this.#awaiting || this.#standby)
						await this.#taken(REVIVE_PING_MS);
					if (this.#instance === instance) return;
				} else if (
					// a worker of a build that does not name itself: soon after a
					// handshake its revive is usually from the worker that handshake
					// started, which knows us already. Usually: a worker that stopped
					// right after it (Chrome stops idle ones; a crash) took the
					// registration with it, and its successor's revive is the only one
					// there will be. So ask over the port instead of assuming: an
					// answer means it knows us, silence or a dead port means shake
					// hands again
					Date.now() - this.lastHandshake <= REVIVE_GUARD_MS &&
					(await this.#knownToWorker())
				)
					return;
				const active = navigator.serviceWorker.controller;
				this.serviceworker =
					active && this.#ours(active)
						? active
						: (this.#registration?.active ?? source);
				this.#handshake();
			},
			{ signal: this.#abort.signal },
		);

		// back from the back/forward cache: Chrome closed the page's
		// WebSockets on the way in, the transport's wisp connection with them
		// (RevivingTransport)
		window.addEventListener(
			'pageshow',
			(event) => {
				if (!event.persisted) return;
				if (this.#worker instanceof TransportWorker)
					this.#worker.connectionLost();
				else connectionLost(this.transport);
			},
			{ signal: this.#abort.signal },
		);

		// the tab is going away for good (not into the back/forward cache):
		// the worker forgets this controller now, so a link copied from it goes
		// to a live controller at once rather than to a dead port
		window.addEventListener(
			'pagehide',
			(event) => {
				if (event.persisted) return;
				// what the transport worker serves ends with this page (a page
				// that hosts the transport itself says so in serveTransport)
				if (this.#worker instanceof TransportWorker) this.#worker.goodbye();
				// without an address yet the worker never heard of this controller
				if (!this.id) return;
				try {
					this.serviceworker.postMessage({
						[CONTROLLER_CLOSE]: { directory: this.config.directory },
					});
				} catch (error) {
					// a worker that is already gone has nothing to forget
				}
			},
			{ signal: this.#abort.signal },
		);

		// a worker still installing (a registration just made) is spoken to
		// once it is activated, or after REGISTER_WAIT_MS with whatever the
		// registration has by then; anything else (a test double included)
		// gets the handshake at once
		const speak = () => {
			// Re-fetch or re-register once if the registration arrived empty or
			// its worker turned redundant without an active replacement.
			const reregisterOnce = async (
				hintUrl?: string,
			): Promise<ServiceWorker | null> => {
				try {
					const fresh = await navigator.serviceWorker.getRegistration(
						this.directory.href,
					);
					if (fresh) {
						this.#registration = fresh;
						const candidate = fresh.active || fresh.waiting || fresh.installing;
						if (candidate && candidate.state !== 'redundant') return candidate;
					}
					const scriptUrl =
						hintUrl ||
						serviceWorkerScript(
							this.directory,
							this.config.assets,
							this.profile,
						);
					const reg = await navigator.serviceWorker.register(scriptUrl, {
						scope: this.directory.href,
						updateViaCache: 'none',
					});
					this.#registration = reg;
					return reg.active || reg.waiting || reg.installing || null;
				} catch {
					return null;
				}
			};
			const waitForWorker = async (worker: ServiceWorker) => {
				const deadline = Date.now() + REGISTER_WAIT_MS;
				let current: ServiceWorker | null | undefined = worker;
				let retriedRegister = false;
				while (current && Date.now() < deadline) {
					if ((current.state as ServiceWorkerState) === 'activated') {
						this.serviceworker = current;
						return;
					}
					if (current.state === 'redundant') {
						let replacement =
							this.#registration?.active ||
							this.#registration?.waiting ||
							this.#registration?.installing;
						if ((!replacement || replacement === current) && !retriedRegister) {
							retriedRegister = true;
							replacement =
								(await reregisterOnce(current.scriptURL || undefined)) ??
								undefined;
						}
						if (!replacement || replacement === current) break;
						current = replacement;
						this.serviceworker = replacement;
						continue;
					}
					try {
						const ready = activated(current);
						ready.catch(() => {});
						await Promise.race([
							ready,
							sleep(Math.max(0, deadline - Date.now())),
						]);
					} catch {
						// current became redundant; loop re-reads the registration
						continue;
					}
					if ((current.state as ServiceWorkerState) === 'activated') {
						this.serviceworker = current;
						return;
					}
				}
				const active = this.#registration?.active;
				if (active && this.serviceworker?.state !== 'activated')
					this.serviceworker = active;
			};
			const proceed = (worker: ServiceWorker) => {
				const state = worker.state;
				if (
					state === 'installing' ||
					state === 'installed' ||
					state === 'activating' ||
					state === 'redundant'
				)
					waitForWorker(worker).then(() => {
						if (this.#closed) return;
						if (this.serviceworker && this.serviceworker.state !== 'redundant')
							this.#handshake();
						else if (this.#registration?.active) {
							this.serviceworker = this.#registration.active;
							this.#handshake();
						} else {
							this.#readyReject(
								new Error(
									`No active service worker for ${this.directory.href}`,
								),
							);
						}
					});
				else this.#handshake();
				// a worker that activates after this handshake (a deploy the
				// browser installs while the page is open) is adopted without a
				// reload
				this.#watchRegistration();
			};
			if (!this.serviceworker) {
				if (!this.#registration) return;
				reregisterOnce().then((recovered) => {
					if (this.#closed) return;
					if (!recovered) {
						this.#readyReject(
							new Error(
								`No service worker in the registration for ${this.directory.href}`,
							),
						);
						return;
					}
					this.serviceworker = recovered;
					proceed(recovered);
				});
				return;
			}
			proceed(this.serviceworker);
		};
		// a registration still to come is spoken to when it comes (its
		// failure is #hostReady's, which wait() reports)
		if (registered) registered.then(speak, () => {});
		else speak();
		navigator.serviceWorker.addEventListener(
			'controllerchange',
			() => {
				const controller = navigator.serviceWorker.controller;
				if (
					controller &&
					controller !== this.serviceworker &&
					this.#ours(controller)
				)
					this.rebind(controller).catch(() => {});
			},
			{ signal: this.#abort.signal },
		);
	}
	/** the handover listeners (onHandover) */
	#handovers = new Set<() => void>();
	/**
	 * @internal `listener` runs when a newer service worker of the
	 * registration takes over, the moment the old one is stopped (Frame.go
	 * sends again a navigation it may have lost); the returned function
	 * removes it
	 */
	onHandover(listener: () => void): () => void {
		this.#handovers.add(listener);
		return () => this.#handovers.delete(listener);
	}
	/** run the handover listeners once `worker` starts activating */
	#takingOver(worker: ServiceWorker) {
		const changed = () => {
			if (worker.state === 'redundant')
				worker.removeEventListener('statechange', changed);
			if (worker.state !== 'activating' && worker.state !== 'activated') return;
			worker.removeEventListener('statechange', changed);
			if (this.#handovers.size === 0) return;
			for (const listener of [...this.#handovers]) listener();
		};
		worker.addEventListener('statechange', changed);
	}
	/** a worker served from our directory (the host's own service worker is not) */
	#ours(worker: ServiceWorker): boolean {
		return worker.scriptURL.startsWith(this.directory.href);
	}
	/**
	 * the registration the host gave, else the one for the directory when its
	 * workers are ours: the registration nearest the directory can be the
	 * host's own at a wider scope (powerMouse's app worker at /), whose
	 * worker never answers a handshake
	 */
	#findRegistration(): Promise<ServiceWorkerRegistration | undefined> {
		if (this.#registration) return Promise.resolve(this.#registration);
		return navigator.serviceWorker
			.getRegistration(this.directory.href)
			.then((registration) => {
				const worker =
					registration?.active ||
					registration?.waiting ||
					registration?.installing;
				return worker && this.#ours(worker) ? registration : undefined;
			});
	}
	async #watchRegistration() {
		try {
			const registration = await this.#findRegistration();
			if (!registration) return;
			const adopt = (worker: ServiceWorker | null) => {
				if (!worker) return;
				this.#takingOver(worker);
				activated(worker).then(
					() => {
						// heal() rebinds on its own once its worker is activated
						if (worker !== this.serviceworker && !this.#healing)
							this.rebind(worker).catch(() => {});
					},
					() => {},
				);
			};
			registration.addEventListener(
				'updatefound',
				() => adopt(registration.installing),
				{ signal: this.#abort.signal },
			);
			adopt(registration.installing || registration.waiting);
		} catch (error) {
			// no registration to watch
		}
	}
	/**
	 * The service worker answered the handshake with another build: the page
	 * loaded a newer bundle than the worker still active (a deploy the browser
	 * has not finished installing), or the other way round. Update the
	 * registration and, when the new worker activates within the grace
	 * period, bind to it and shake hands again. Otherwise the user is not kept
	 * waiting: `wait()` resolves on the worker we have, `stale` records both
	 * builds (a `stale` event for the host's notice) and the new worker is
	 * adopted when it does activate (the old one may be pinned by a request
	 * that never settles).
	 */
	async #heal(build: string) {
		const settle = async (latest = false) => {
			this.#healing = false;
			// which side is the newer build: the worker, when an update check
			// found nothing newer than it (the page loaded before a deploy and
			// only a reload brings the builds together), the controller, when
			// a newer worker is installing; unknown otherwise
			const registration = latest
				? undefined
				: await this.#findRegistration().catch(() => undefined);
			const newer: StaleInfo['newer'] = latest
				? 'worker'
				: registration?.installing || registration?.waiting
					? 'controller'
					: null;
			if (this.stale?.worker !== build)
				console.warn(
					newer === 'worker'
						? `Stomp: this page runs build ${BUILD} and the service worker is build ${build}, the newest the server has: the page loaded before a deploy. Continuing on the newer worker; reload the page to run build ${build}.`
						: newer === 'controller'
							? `Stomp: the controller is build ${BUILD}, the service worker is build ${build}; the new worker has not activated yet, continuing with the old one and switching when it does`
							: `Stomp: the controller is build ${BUILD}, the service worker is build ${build}, and no other worker could be found; continuing with the worker at hand`,
				);
			this.stale = { controller: BUILD, worker: build, newer };
			this.config = { ...this.config, build };
			this.isReady = true;
			this.#readySettled = true;
			this.#readyResolve();
			// the extensions run on the worker at hand too
			this.#extensionHub.start();
			this.dispatchEvent(new CustomEvent('stale', { detail: this.stale }));
		};
		// the second mismatch in a row: the update did not help
		if (this.#healing) return settle();
		this.#healing = true;
		console.warn(
			`Stomp: the controller is build ${BUILD}, the service worker is build ${build}; updating the service worker`,
		);
		try {
			const worker = await Promise.race([
				this.#updatedWorker(),
				sleep(UPDATE_GRACE_MS).then(() => null),
			]);
			if (!worker || worker === 'latest') return settle(worker === 'latest');
			await this.rebind(worker);
		} catch (error) {
			settle();
		}
	}
	/**
	 * The registration's newer worker, activated: one the browser already
	 * found, or one an update finds now. `latest` when an update check ran
	 * and found nothing newer than the worker this controller talks to,
	 * which is the registration's active one: that worker is the newest the
	 * server has. Null when there is nothing newer and no check could say so
	 * (no registration, an update that failed).
	 */
	async #updatedWorker(): Promise<ServiceWorker | 'latest' | null> {
		const registration = await this.#findRegistration();
		if (!registration) return null;
		// the registration's active worker is not the one we were handed (the
		// host picked while a newer one was installing): that one, now
		const active = registration.active;
		if (active && active !== this.serviceworker) return active;
		let worker: ServiceWorker | null =
			registration.installing || registration.waiting;
		let checked = false;
		if (!worker) {
			const found = new Promise<ServiceWorker | null>((resolve) =>
				registration.addEventListener(
					'updatefound',
					() => resolve(registration.installing),
					{ once: true },
				),
			);
			checked = await registration.update().then(
				() => true,
				() => false,
			);
			worker = await Promise.race([
				found,
				sleep(UPDATE_FOUND_MS).then(
					() => registration.installing || registration.waiting,
				),
			]);
		}
		if (worker) return activated(worker);
		return checked && registration.active === this.serviceworker
			? 'latest'
			: null;
	}
	/**
	 * Talk to another service worker from now on (default: the registration's
	 * active worker) and shake hands again; the next ready answer settles
	 * `wait()` as usual. Hosts that update the worker themselves call this
	 * instead of reaching into the controller.
	 */
	async rebind(worker?: ServiceWorker): Promise<void> {
		if (!worker) {
			const registration = await this.#findRegistration();
			worker = registration?.active ?? undefined;
			if (!worker)
				throw new Error(`No active service worker for ${this.directory.href}`);
		}
		this.serviceworker = worker;
		this.#handshake();
	}
	/**
	 * Start the transport worker and have it host `descriptor`. When the
	 * worker cannot start or the module cannot be imported there, the page
	 * imports it instead (the `transporthost` event tells the host); when
	 * that fails too, the controller holds a transport that fails every
	 * request until `setTransport()` gives it one.
	 */
	/** the transport worker's script, in this controller's profile (src/profile.ts) */
	#transportScript(): URL {
		return profileScriptURL(
			new URL(assetFile(this.config.assets, 'transportWorker'), this.directory),
			this.profile,
		);
	}
	async #startWorker(descriptor: TransportDescriptor): Promise<void> {
		if (this.#closed) return;
		const url = this.#transportScript();
		let worker: TransportWorker | undefined;
		try {
			worker = new TransportWorker(
				url,
				this.#handshakeHeaders,
				this.#keepAlive,
				this.#admitSession,
				this.#carrierChosen,
				(note) => this.#note(note),
				bootWorker(url),
			);
			if (this.#closed) {
				worker.terminate();
				return;
			}
			this.#worker = worker;
			if (this.#debugTransport) worker.debugTransport(true);
			const host = this.#carrierHost(descriptor);
			if (host) worker.carrierHost(host);
			const shared = withSharedWorker(
				resolvedModule(descriptor, this.directory.href),
				location.href,
			);
			await worker.init(shared.descriptor, shared.transfer);
			if (this.#closed) {
				worker.terminate();
				if (this.#worker === worker) this.#worker = undefined;
				return;
			}
			// the host's own view of the transport, served by the worker like
			// the service worker's
			this.transport = new RemoteTransport(worker.serve());
		} catch (error) {
			if (this.#worker === worker) this.#worker = undefined;
			worker?.terminate();
			if (this.#closed) return;
			console.warn(
				'Stomp: the transport worker could not host the transport, hosting it in the page',
				error,
			);
			this.transportHost = 'page';
			await this.#importInPage(descriptor);
			this.dispatchEvent(
				new CustomEvent('transporthost', { detail: { host: 'page', error } }),
			);
		}
	}
	/**
	 * A controller that hosts its transport in the page has no worker to
	 * keep the time for #keepAlive: the transport worker's script is started
	 * for its clock alone (it imports nothing until it is told to). Where
	 * that script cannot start either (the reason some transports are in the
	 * page), the page's own timer is what there is: good for five minutes
	 * of a hidden tab, once a minute after.
	 */
	#startClock() {
		if (this.#closed) return;
		const own = () => {
			if (this.#closed) return;
			this.#clockTimer = setInterval(this.#keepAlive, KEEPALIVE_MS);
		};
		try {
			const url = this.#transportScript();
			const clock = new TransportWorker(
				url,
				this.#handshakeHeaders,
				this.#keepAlive,
				undefined,
				undefined,
				undefined,
				bootWorker(url),
			);
			this.#clock = clock;
			clock.onFailure(() => {
				clock.terminate();
				if (this.#clock === clock) this.#clock = undefined;
				own();
			});
		} catch (error) {
			own();
		}
	}
	/**
	 * The carrier host's port, for a descriptor whose transport rides a wisp
	 * carrier (a `wisp` URL): the SharedWorker that keeps the origin's wisp
	 * connections up across reloads and tabs (carrierHost.ts). Null without
	 * one; the transport opens its own carrier then.
	 */
	#carrierHost(descriptor: TransportDescriptor): MessagePort | null {
		const first = descriptor.options?.[0] as { wisp?: unknown } | undefined;
		if (!this.#sharesCarrier || typeof first?.wisp !== 'string') return null;
		return startCarrierHost(this.#transportScript());
	}
	/** import a descriptor's module in this page (`host: 'page'`, or the worker fallback) */
	async #importInPage(descriptor: TransportDescriptor): Promise<void> {
		const host = this.#carrierHost(descriptor);
		if (host) useCarrierHost(host);
		try {
			this.transport = await importTransport(
				withSharedWorker(descriptor, location.href).descriptor,
				this.directory.href,
			);
		} catch (error) {
			console.error('Stomp: the transport module could not be imported', error);
			this.transport = failingTransport(error);
		}
	}
	/** whether the worker at the other end of our port answers within REVIVE_PING_MS (it holds this controller) */
	async #knownToWorker(): Promise<boolean> {
		const rpc = this.#rpc;
		if (!rpc) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				rpc.call('route', 'https://example.com/'),
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error('no answer')),
						REVIVE_PING_MS,
					);
				}),
			]);
			return true;
		} catch (error) {
			return false;
		} finally {
			clearTimeout(timer);
		}
	}
	/** resolves when the worker has taken the handshake on its way (hello), or after `ms` */
	#taken(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				this.#takenWaiters.delete(done);
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(done, ms);
			this.#takenWaiters.add(done);
		});
	}
	/** the handshake on its way was taken, or will not be (its port closed) */
	#settleTaken() {
		this.#awaiting = false;
		if (this.#takenWaiters.size === 0) return;
		for (const done of [...this.#takenWaiters]) done();
	}
	/** (re)register with the service worker once the transport is hosted */
	#handshake() {
		this.#hostReady.then(
			() => {
				if (this.#closed) return;
				this.#handshakeNow();
			},
			() => {
				// the controller could not start (the constructor said why)
			},
		);
	}
	/**
	 * Wait for the rewriter's wasm core module to load and compile
	 * (#compileModules), and fail with the asset's key when the host does
	 * not serve it: the rewriter is wasm-only, so without the module no
	 * script can be rewritten. The first handshake waits for this, so the
	 * controller hands nothing to the service worker and `wait()` rejects.
	 */
	async #rewriterReady(): Promise<void> {
		if (this.#closed || this.directOnly) return;
		await this.#loaded;
		const compiled = (await this.#compiled) ?? {};
		if (this.#closed || this.directOnly) return;
		if (this.#init.agent ? !this.#modules?.core : !compiled.core) {
			const url = new URL(
				assetName(this.config.assets, 'core'),
				this.directory,
			);
			// the bytes came and the page may not compile them: Chrome's
			// CompileError names the policy ("violates the following Content
			// Security policy directive")
			const failure = this.#moduleFailures.core as Error | undefined;
			if (
				failure?.name === 'CompileError' &&
				/content security policy/i.test(String(failure.message))
			)
				throw new Error(
					`Stomp: this page's Content-Security-Policy does not let it compile WebAssembly, and the rewriter is the wasm core module (${url.href}). Add 'wasm-unsafe-eval' to the policy's script-src (or default-src).`,
					{ cause: failure },
				);
			throw new Error(
				`Stomp: the host does not serve the asset 'core' (${url.href}). The rewriter is the wasm core module; serve dist/${DEFAULT_ASSETS.core} beside the other bundles, or name it in init.assets.core.`,
			);
		}
		await this.#fetchLibrary();
	}
	/**
	 * Fetch the document bundle by the URL a proxied document's shell loads
	 * it with, so that the HTTP cache has it when the first document asks:
	 * that document downloaded all of it (510 KB), its parser waiting
	 * between its first byte and its first script. A host that serves it
	 * no-cache (the demo) still has each document ask whether it changed.
	 * Nothing waits for this, and a failure leaves the document to fetch
	 * the bundle itself, as before.
	 */
	#warmBundle() {
		const url = new URL(injectDocumentFile(this.config), this.directory);
		fetch(url)
			.then((response) => response.arrayBuffer())
			.catch(() => {});
	}
	/**
	 * Fetch the light rewriter library asset (`init.assets.rewriterLib`) by the
	 * URL a page's shell loads it with (src/routeURL.ts), which leaves it in
	 * the HTTP cache where a proxied top's shell and a sandboxed frame's
	 * synchronous request find it. The library is the wasm glue the inject
	 * bundles do not carry; a top cannot rewrite without it. Throws, with the
	 * asset's key, when the host does not serve it.
	 */
	async #fetchLibrary(): Promise<void> {
		const url = new URL(libraryFile(this.config.assets), this.directory);
		const missing = (why: string) =>
			new Error(
				`Stomp: the host does not serve the asset 'rewriterLib' (${why} for ${url.href}). The inject bundles load the light rewriter library from that file; serve dist/${DEFAULT_ASSETS.rewriterLib} beside the other bundles, or name it in init.assets.rewriterLib.`,
			);
		let response: Response;
		try {
			response = await bootFetch(url);
		} catch (error) {
			throw missing(`${error}`);
		}
		if (!response.ok) throw missing(`HTTP ${response.status}`);
		// a host that answers every path with its own page
		const type = response.headers.get('content-type') ?? '';
		if (
			type === 'text/html' ||
			(type.length >= 9 &&
				(type.charCodeAt(0) | 32) === 116 &&
				type.charCodeAt(4) === 47 &&
				TEXT_HTML_RE.test(type))
		)
			throw missing(`a ${type} answer`);
		// the cache keeps a response that was read to its end
		const bytes = await response.arrayBuffer();
		// a slot's agent makes the library its slot's frames share from it
		// (src/controller/slotLibrary.ts)
		if (this.#init.agent) this.#libraryText = UTF8_DECODER.decode(bytes);
	}
	/** the light rewriter library's file as a slot's agent read it (#fetchLibrary), null elsewhere @internal */
	get libraryText(): string | null {
		return this.#libraryText;
	}
	#libraryText: string | null = null;
	/**
	 * What the browser makes of cross-origin isolation (./isolationProbe.ts),
	 * asked once the worker first needs it and kept; asked again after it
	 * could not tell
	 */
	#isolationEngine(): Promise<IsolationEngine | null> {
		this.#isolationProbe ??= probeIsolation(this.config.directory).then(
			(engine) => {
				if (!engine) this.#isolationProbe = undefined;
				return engine;
			},
		);
		return this.#isolationProbe;
	}
	#isolationProbe?: Promise<IsolationEngine | null>;
	/** the clients the worker said show a page isolated natively without isolation (NavigateInfo.isolation) */
	#isolationWanted = new Set<string>();
	/**
	 * The agent that reaches the documents a Document-Isolation-Policy of
	 * the proxy's own isolates, out of this realm's reach (./apart.ts): made
	 * the first time a frame shows one, null when it could not start (it is
	 * tried again a minute later)
	 */
	#apart: Promise<ApartAgent | null> | null = null;
	/** the worker served a document with the proxy's Document-Isolation-Policy (Controllerbound apartServed) */
	#apartServed = false;
	/** @internal the agent of the documents a Document-Isolation-Policy isolates (./apart.ts) */
	apartAgent(): Promise<ApartAgent | null> {
		// none before the worker served such a document: until then a frame
		// out of reach shows the host's initial about:blank (each new tab of
		// a RemoteController's host), an error page or another origin, which
		// no agent reaches, and starting one there put a document of its own
		// in a process of its own under every such host
		if (!this.#apartServed) return Promise.resolve(null);
		return (this.#apart ??= (async () => {
			await this.#ready;
			const token = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
			const agent = await this.#call('apartAgent', {
				token,
				script: new URL(
					assetFile(this.config.assets, 'controllerFrameScript'),
					this.directory,
				).href,
			})
				.then(() =>
					ApartAgent.start(new URL(`${APART_ROUTE}/${token}`, this.directory), {
						client: helperNames(this.config).client,
						up: (this.#init.framesUp ?? 0) + 1,
					}),
				)
				.catch(() => null);
			if (!agent) {
				setTimeout(() => (this.#apart = null), 60_000);
				return null;
			}
			// what the documents read synchronously of the controller's window
			const geometry = sharedGeometry(window);
			if (geometry) agent.geometry(geometry);
			const core = this.#modules?.core;
			if (core) agent.core(core.slice(0));
			return agent;
		})());
	}
	/**
	 * @internal what the agent says of the frame at `path` (its indices from
	 * the window whose frames they are), null when no agent reaches it
	 */
	async apartInfo(path: number[]): Promise<ApartFrameInfo | null> {
		return (await this.apartAgent())?.info(path) ?? null;
	}
	/** @internal step, reload or mark the frame at `path` through the agent; null when no agent reaches it */
	async apartCommand(
		path: number[],
		command: ApartCommand,
	): Promise<boolean | null> {
		return (await this.apartAgent())?.command(path, command) ?? null;
	}
	/** @internal a document of the frame at `path`, out of reach here, reported a user activation */
	apartActivated(path: number[], token: string, nested: boolean) {
		void this.apartAgent().then((agent) =>
			agent?.activated(path, token, nested),
		);
	}
	/**
	 * The wasm artifacts, loaded once and compiled once, here. The rewrite
	 * workers share this page's agent cluster and get the compiled modules,
	 * which they only instantiate. The service worker does not (a message
	 * holding a WebAssembly.Module never reaches it), so it gets the bytes
	 * and compiles them on its own thread: with the next handshake, or now
	 * when it already shook hands. One that fails to load or compile is left
	 * out, and its JavaScript rewriter answers. The blocker's module
	 * (`adblock`, docs/adblock.md) runs in the service worker alone: its
	 * bytes go there, and the module compiled here is kept and run once on
	 * a small engine by a rewrite worker (#blockerHeld).
	 */
	async #compileModules(names: readonly BundleAsset[], compile = true) {
		const compiled: Record<string, WebAssembly.Module> = {};
		if (this.#closed) return compiled;
		const loaded: Record<string, ArrayBuffer> = {};
		await Promise.all(
			names.map(async (name) => {
				try {
					// the core module by the URL a page's synchronous fetch of it
					// asks (routeURL.ts coreWasm), which the HTTP cache answers
					const response = await bootFetch(
						new URL(
							name === 'core'
								? coreFile(this.config.assets)
								: name === 'blocker'
									? assetFile(this.config.assets, name)
									: assetName(this.config.assets, name),
							this.directory,
						),
					);
					if (!response.ok) throw new Error(`HTTP ${response.status}`);
					const canStream =
						typeof WebAssembly === 'object' &&
						typeof WebAssembly.compileStreaming === 'function' &&
						typeof response.clone === 'function' &&
						!response.bodyUsed &&
						!response.body?.locked;
					if (name === 'blocker') {
						if (!this.#blockerHeld && canStream) {
							const streamCopy = response.clone();
							const bytesPromise = response.arrayBuffer();
							void WebAssembly.compileStreaming(streamCopy)
								.catch(() => bytesPromise.then((b) => compileModule(b)))
								.then(
									(module) => {
										this.#blockerHeld = module;
										this.#rewriteWorkers?.warmBlocker(module);
									},
									() => {},
								);
							loaded[name] = await bytesPromise;
						} else {
							const bytes = await response.arrayBuffer();
							if (!this.#blockerHeld)
								void compileModule(bytes).then(
									(module) => {
										this.#blockerHeld = module;
										this.#rewriteWorkers?.warmBlocker(module);
									},
									() => {},
								);
							loaded[name] = bytes;
						}
					} else if (compile && canStream) {
						const streamCopy = response.clone();
						const bytesPromise = response.arrayBuffer();
						const [module, bytes] = await Promise.all([
							WebAssembly.compileStreaming(streamCopy).catch(() =>
								bytesPromise.then((b) => compileModule(b)),
							),
							bytesPromise,
						]);
						compiled[name] = module;
						if (name === 'core')
							publishCore(this.config.names?.client, compiled[name]);
						loaded[name] = bytes;
					} else {
						const bytes = await response.arrayBuffer();
						if (compile) {
							compiled[name] = await compileModule(bytes);
							if (name === 'core')
								publishCore(this.config.names?.client, compiled[name]);
						}
						loaded[name] = bytes;
					}
				} catch (error) {
					if (this.#closed) return;
					this.#moduleFailures[name] = error;
					// a blocker nobody asked for (it is on by default) is not a
					// fault of the host's: said once, and not as a warning
					if (name === 'blocker' && this.#adblock?.byDefault)
						console.info(
							'Stomp: the content blocker is off, its module did not load',
							error,
						);
					else console.warn(`Stomp: the ${name} module did not load`, error);
				}
			}),
		);
		// the rewriter's modules and the blocker's load apart: neither load
		// drops what the other brought
		this.#modules = { ...this.#modules, ...loaded };
		let hasCompiled = false;
		for (const k in compiled) {
			if (Object.prototype.hasOwnProperty.call(compiled, k)) {
				hasCompiled = true;
				break;
			}
		}
		if (hasCompiled) this.#rewriteWorkers?.adopt(compiled);
		if (this.#port) {
			const message: ControllerModulesMessage = {
				directory: this.config.directory,
				modules: loaded,
			};
			this.serviceworker.postMessage({ [CONTROLLER_MODULES]: message });
		}
		return compiled;
	}
	/** the rewriter's modules compiled, compiled now when they were not (a slot's agent) */
	#compiledNow(): Promise<Record<string, WebAssembly.Module>> {
		return (this.#compiled ??= this.#loaded.then(async () => {
			const compiled: Record<string, WebAssembly.Module> = {};
			for (const name of WASM_ASSETS) {
				const bytes = this.#modules?.[name];
				if (!bytes) continue;
				try {
					compiled[name] = await compileModule(bytes);
					if (name === 'core')
						publishCore(this.config.names?.client, compiled[name]);
				} catch (error) {
					console.warn(`Stomp: the ${name} module did not compile`, error);
				}
			}
			return compiled;
		}));
	}
	/** @internal the wasm modules each thread holds, by Assets key (tests: `rewriter: 'wasm'` reached every thread) */
	async wasmModules(): Promise<{
		serviceWorker: string[];
		rewriteWorkers: string[][];
	}> {
		await this.wait();
		const rpc = this.#rpc;
		if (this.#closed || !rpc) throw new Error('Controller closed');
		return {
			serviceWorker: await rpc.call('modules', undefined),
			rewriteWorkers: this.#rewriteWorkers?.held() ?? [],
		};
	}
	/** @internal the public suffix list the service worker answers sites from (its suffix module's), null while tldts answers (tests) */
	async suffixList(): Promise<{ commit: string; date: string } | null> {
		await this.wait();
		const rpc = this.#rpc;
		if (this.#closed || !rpc) throw new Error('Controller closed');
		return rpc.call('suffixList', undefined);
	}
	/** what waits for the worker from here on waits for the next handshake's answer */
	#expectHandshake() {
		this.isReady = false;
		if (!this.#readySettled) return;
		this.#readySettled = false;
		this.#ready = new Promise((resolve, reject) => {
			this.#readyResolve = resolve;
			this.#readyReject = reject;
		});
		this.#ready.catch(() => {});
	}
	/** the channel in use goes: what waits for the worker waits for the next handshake's answer */
	#retire() {
		if (this.#port) {
			// the worker hears it first: it lets the channel go once what is
			// in flight on it is answered. Calls of ours on it are made again
			// on the next channel (#call)
			this.#rpc?.call('retire', undefined).catch(() => {});
			try {
				this.#rpc?.abort('Service worker replaced');
			} catch {
				// Ignore rpc abort errors during retire.
			}
			this.#linger(this.#port, this.#stopServing);
		}

		this.#expectHandshake();
		this.lastHandshake = Date.now();
		this.#awaiting = true;
		this.#instance = undefined;
		// a new handshake is a new (or restarted) service worker: it holds no
		// port to the emulated workers this controller hosts, and starts them
		// again when it needs them
		for (const port of this.#adblockPorts.values()) {
			try {
				port.close();
			} catch {
				// adblock port already closed
			}
		}
		this.#adblockPorts.clear();
		this.#closeShadowBlocker();
		for (const worker of this.#serviceWorkers.values()) {
			try {
				worker.terminate();
			} catch {
				// worker already terminated
			}
		}
		this.#serviceWorkers.clear();
	}
	/**
	 * A channel this controller let go of: it goes on answering the worker
	 * (its transport, when it is served on this port, and its calls) until
	 * the worker closes it, once nothing is in flight there, or LINGER_MS.
	 * Closed at once, it failed every request in flight on it: a page's
	 * fetches, and a navigation as the host's error page (502)
	 */
	#linger(port: MessagePort, stopServing?: () => void) {
		const timer = setTimeout(() => {
			stopServing?.();
			port.close();
		}, LINGER_MS);
		port.addEventListener(
			'close',
			() => {
				clearTimeout(timer);
				stopServing?.();
			},
			{ once: true },
		);
	}
	/**
	 * a handshake offered for a stopped worker only (see #handshakeNow) is
	 * withdrawn. `linger`: for a handshake made in its place, while the worker
	 * may have taken the offer already (it says so a moment later): what it
	 * sent on the offer's channel is answered there (#linger)
	 */
	#dropStandby(linger = false) {
		const standby = this.#standby;
		if (!standby) return;
		this.#standby = undefined;
		if (linger) this.#linger(standby.port, standby.stopServing);
		else {
			standby.stopServing?.();
			standby.port.close();
		}
		if (this.#takenWaiters.size === 0) return;
		for (const done of [...this.#takenWaiters]) done();
	}
	/**
	 * A page of ours has waited a moment for the worker inside one of its
	 * own tasks (a synchronous ask: document.cookie, localStorage, a
	 * synchronous XMLHttpRequest; see the bundle's Sync module) and says so
	 * with an event on this window. When the browser stopped the worker, the
	 * one the page's ask started knows no controller, and its revive waits
	 * in this thread's queue behind the page: the page spun to its limit (10
	 * seconds, 30 for a request) for an answer that could not come. So the
	 * handshake the revive would cause is offered now, from inside the
	 * page's task: every part of it is a message. Offered, not made: a
	 * worker that is running and only busy keeps the channel it has.
	 *
	 * An offer carries all a handshake does (the wasm modules, a port per
	 * rewrite worker), so one is made only where it can matter: never while
	 * another is on its way, and not again soon after the worker that has
	 * this controller declined one (DECLINED_HOLD_MS). A page making slow
	 * synchronous requests to a running worker, which every one of those
	 * asks would otherwise answer with an offer, gets one.
	 */
	#standIn() {
		if (!this.lastHandshake || this.#awaiting) return;
		const now = Date.now();
		if (this.#standby) {
			if (now - this.#standby.at < STANDBY_STALE_MS) return;
			this.#dropStandby();
		}
		const declined = this.#declined;
		if (
			declined &&
			declined.instance === this.#instance &&
			now - declined.at < DECLINED_HOLD_MS
		)
			return;
		this.#handshakeNow(true);
	}
	/**
	 * (Re)register with the service worker over a fresh MessageChannel. A
	 * `standby` handshake is for a worker that does not know this controller
	 * (one the browser stopped and something started again): a worker that
	 * knows it closes the offer's ports and nothing changes, a worker that
	 * takes it says so (hello), and the channel is this one from then on.
	 */
	#handshakeNow(standby = false) {
		if (this.#closed) return;
		this.#dropStandby(!standby);
		if (!standby) this.#retire();

		const channel = new MessageChannel();
		const port = channel.port1;
		if (!standby) this.#port = port;
		// the modules go first on the port (ControllerInitMessage
		// modulesOnPort); a worker that does not say it took them there (of
		// an earlier build) is sent them as for a load after the handshake
		const modules = this.#modules;
		let modulesTaken = !modules;
		const modulesAfter = () => {
			if (modulesTaken) return;
			modulesTaken = true;
			const message: ControllerModulesMessage = {
				directory: this.config.directory,
				modules: modules!,
			};
			this.serviceworker.postMessage({ [CONTROLLER_MODULES]: message });
		};
		let stopServing: (() => void) | undefined;
		/** whether this channel is the one in use; a standby offer the worker answers becomes it */
		const current = (): boolean => {
			if (this.#port === port) return true;
			if (this.#standby?.port !== port) return false;
			this.#standby = undefined;
			this.#retire();
			this.#port = port;
			this.#rpc = rpc;
			this.#stopServing = stopServing;
			this.#postClientHints();
			return true;
		};
		// the worker dropped this controller (another took its id) or went
		// away: a call on the dead port would wait forever, so every pending
		// and later one fails at once
		// (a worker that went away comes back knowing no controller and asks
		// for a handshake: calls wait for that one, see #call; a controller
		// another took the id of has nothing to wait for)
		let superseded = false;
		port.addEventListener('close', () => {
			// the worker knows this controller and declined the offer
			if (this.#standby?.port === port) this.#dropStandby();
			if (this.#port !== port) return;
			try {
				rpc.abort('Service worker port closed');
			} catch {
				// Ignore rpc abort errors on port close.
			}
			this.#settleTaken();
			if (!superseded) this.#expectHandshake();
		});

		const rpc = new RpcHelper<Controllerbound, SWbound>(
			{
				hello: async (info) => {
					if (!current()) return;
					this.#instance = info?.instance;
					if (info?.portModules) modulesTaken = true;
					else modulesAfter();
					this.#settleTaken();
					this.#init.agent?.heard?.();
				},
				replaced: async () => {
					if (this.#port !== port) return;
					superseded = true;
					rpc.abort('Controller replaced');
				},
				isolationEngine: async () => [await this.#isolationEngine(), []],
				isolationWanted: async (client) => {
					if (typeof client !== 'string') return;
					keepClient(this.#isolationWanted, client);
					this.#init.onIsolationWanted?.(client);
				},
				apartServed: async () => {
					this.#apartServed = true;
				},
				// (kept a while: the worker reads it at once)
				blobProbe: async () => {
					const url = URL.createObjectURL(new Blob([]));
					setTimeout(() => URL.revokeObjectURL(url), 10000);
					return [url, []];
				},
				syncFreezes: async () => [await takeSyncFreezes(), []],
				mediaVerdict: async (constraints) => [
					await mediaVerdict(constraints),
					[],
				],
				permission: async (info) => [await this.#askPermission(info), []],
				siteSlot: async (site) => [
					this.#init.agent
						? await this.#init.agent.siteSlot(site)
						: this.#sites
							? ((await this.#sites.originOf(site, location.origin)) ??
								location.origin)
							: null,
					[],
				],
				siteHomed: async (site) => [
					(await this.#sites?.homed(site)) ?? false,
					[],
				],
				blockerPort: async () => {
					const blocker = this.#init.agent?.blocker?.() ?? null;
					return [blocker, blocker ? [blocker] : []];
				},
				extensionsPort: async () => {
					const extensions = this.#init.agent?.extensions?.() ?? null;
					return [extensions, extensions ? [extensions] : []];
				},
				passkeyPrompt: async ({ request, port }) => [
					await this.#passkeyPrompt(request, port),
					[],
				],
				extensionPrompt: async (request) => [
					await this.#extensionPrompt(request),
					[],
				],
				extensionGesture: async (client) => [
					await this.#extensionGesture(client),
					[],
				],
				passkeyFocused: async (client) => [
					await this.#passkeyFocused(client),
					[],
				],
				identityChooser: async ({ request, port }) => [
					await this.#identityChooser(request, port),
					[],
				],
				crossSite: async (args) => [
					this.#init.agent
						? await this.#init.agent.crossSite(args)
						: this.#sites
							? await this.#sites.cross(args.site, args.arrival)
							: null,
					[],
				],
				ready: async (info) => {
					if (!current()) return;
					// a worker of a build that says no hello
					if (this.#awaiting) this.#settleTaken();
					modulesAfter();
					const build = info?.build;
					// the worker we already settled on as stale answers again
					// (it restarted): nothing new to heal
					if (
						build !== undefined &&
						build !== BUILD &&
						this.stale?.worker !== build
					) {
						this.#heal(build);
						return;
					}
					this.#healing = false;
					// the id both sides agreed on, visible to the host
					if (build !== undefined) this.config = { ...this.config, build };
					// the rules travel with every handshake (a new worker starts empty)
					if (this.#rules.length) await rpc.call('rules', this.#rules);
					// the shields travel with every handshake too (a new worker
					// starts with none)
					const shields = this.#shields.all();
					if (shields.length)
						await rpc.call('shields', { list: shields, seed: this.#fpSeed });
					// how the host was loaded is said once: it is about the pages
					// the host shows again right after
					const reloaded = this.#hostReload;
					this.#hostReload = null;
					const mode = await reloaded;
					if (mode) await rpc.call('hostReload', mode);
					if (this.stale && build === BUILD) {
						this.stale = null;
						this.dispatchEvent(
							new CustomEvent('rebind', { detail: { build } }),
						);
					}
					this.isReady = true;
					this.#readySettled = true;
					this.#readyResolve();
					void this.#warmCodec();
					// the extensions' backgrounds start with the controller
					this.#extensionHub.start();
				},
				startServiceWorker: async ({ id, url, type }) => {
					// a page's emulated service worker (docs/service-workers.md):
					// only this controller holds its Worker, no page reaches it
					const worker = new Worker(url, {
						type: type === 'module' ? 'module' : 'classic',
					});
					// a service worker's uncaught error is its own console's, never
					// the host page's (one that throws at its top level fails its
					// registration instead)
					// (one whose script or module graph did not load fires a plain
					// Event, and never runs: it goes, and the real worker hears so
					// at once, not when its start times out)
					worker.addEventListener('error', (event) => {
						event.preventDefault();
						if (event instanceof ErrorEvent) return;
						worker.terminate();
						if (this.#serviceWorkers.get(id) === worker)
							this.#serviceWorkers.delete(id);
						this.#call('serviceWorkerUnstarted', id).catch(() => {});
					});
					const transport = new MessageChannel();
					if (this.#worker) this.#worker.servePort(transport.port1);
					else
						serveTransport(
							transport.port1,
							() => this.transport,
							this.#handshakeHeaders,
							this.#admitSession,
						);
					// with `rewriter: 'wasm'` the worker rewrites what it evaluates
					// in the modules compiled here, as a page's dedicated worker
					// does in its page's (WORKER_MODULES): it is a worker of this
					// agent cluster, and they follow on a port of their own once
					// they are in, so the worker never waits for them
					const modules = new MessageChannel();
					void this.#compiledNow().then(
						(compiled) => {
							try {
								modules.port1.postMessage({ [WORKER_MODULES]: compiled });
							} catch {
								// worker port closed before modules arrived
							}
						},
						() => {
							// module compilation failed
						},
					);
					worker.postMessage(
						{ [TRANSPORT_INIT]: true, [WORKER_MODULES]: true },
						[transport.port2, modules.port2],
					);
					const channel = new MessageChannel();
					worker.postMessage({ [SW_PORT]: true }, [channel.port2]);
					try {
						this.#serviceWorkers.get(id)?.terminate();
					} catch {
						// previous worker already terminated
					}
					this.#serviceWorkers.set(id, worker);
					return [channel.port1, [channel.port1]];
				},
				stopServiceWorker: async ({ id }) => {
					try {
						this.#serviceWorkers.get(id)?.terminate();
					} catch {
						// worker already terminated
					}
					this.#serviceWorkers.delete(id);
				},
				pageModules: async (port) => {
					// a proxied top's rewriter library (src/inject/rewriter.ts)
					// instantiates the modules this controller compiled. A page
					// outside this agent cluster (a tab opened with noopener)
					// hears a messageerror and keeps the JavaScript rewriter
					const compiled = await this.#compiledNow();
					try {
						port.postMessage({ [PAGE_MODULES]: compiled });
					} catch (error) {
						// the page is gone
					}
				},
				initRemoteTransport: async (given) => {
					// a page's own transport port (its WebSockets): served from the
					// worker when there is one, so the page's sockets run off-thread
					// too. The worker names the page's client (transportClients):
					// its handshakes are asked about as that document's
					const { port, client } =
						given instanceof MessagePort
							? { port: given, client: undefined }
							: given;
					if (!client) {
						if (this.#worker) this.#worker.servePort(port);
						else
							serveTransport(
								port,
								() => this.transport,
								this.#handshakeHeaders,
								this.#admitSession,
							);
						return;
					}
					const decorate = (url: URL, headers: RawHeaders) =>
						this.#handshakeHeaders(url, headers, client);
					const admit = (url: URL, origin: string) =>
						this.#admitSession(url, origin, client);
					const worker = this.#worker;
					if (!worker)
						serveTransport(port, () => this.transport, decorate, admit);
					else if ('serveDecorated' in worker) {
						const asked = new MessageChannel();
						answerDecorate(asked.port2, decorate, admit);
						worker.serveDecorated(port, asked.port1);
					} else worker.servePort(port, decorate, admit);
				},
				request: async (info) => this.#reportRequest(info),
				navigationStayed: async (routed) => this.#navigationStayed(routed),
			},
			CONTROLLER_RPC,
			(data, transfer) => postToPort(port, data, transfer),
		);

		port.addEventListener('message', (event) => {
			const declined = standbyDeclined(event.data);
			if (declined === null) {
				rpc.receive(event.data);
				return;
			}
			// a running worker that has this controller: the offer's ports go
			// now, and it is not made again for a while (see #standIn)
			if (this.#standby?.port !== port) return;
			this.#declined = { instance: declined, at: Date.now() };
			this.#dropStandby();
		});
		port.start();
		if (standby) this.#standby = { port, at: Date.now() };
		else this.#rpc = rpc;

		const transfer: Transferable[] = [channel.port2];
		if (this.#worker) {
			// the service worker's transport is served from the worker, on a
			// port of its own that travels with the handshake
			const transportChannel = new MessageChannel();
			this.#worker.servePort(transportChannel.port1);
			transfer.push(transportChannel.port2);
		} else
			// the service worker's own transport shares this port with the rpc above
			stopServing = serveTransport(
				port,
				() => this.transport,
				this.#handshakeHeaders,
				this.#admitSession,
			);
		if (this.#standby?.port === port) this.#standby.stopServing = stopServing;
		else this.#stopServing = stopServing;

		// a slot's agent: the hub's cookie jar, blocker and extensions, for
		// the slot's worker
		if (this.#init.agent)
			transfer.push(
				this.#init.agent.jar(),
				this.#init.agent.blocker(),
				this.#init.agent.extensions(),
			);

		// the rewrite workers' ports come last (see ControllerInitMessage)
		const rewritePorts = this.#rewriteWorkers?.ports() ?? [];
		transfer.push(...rewritePorts);

		const message: ControllerInitMessage & {
			quickLoad?: boolean;
			edgeBundle?: boolean;
		} = {
			directory: this.config.directory,
			config: this.config,
			build: BUILD,
			token: this.#token,
			quickLoad: this.#quickLoad,
			edgeBundle: this.#edgeBundle,
			transportClients: true,
		};
		if (standby) message.standby = true;
		if (rewritePorts.length) {
			message.rewritePool = {
				ports: rewritePorts.length,
				timeout: this.#rewriteTimeout,
			};
		}
		if (modules) message.modulesOnPort = true;
		if (this.#adblock) message.adblock = this.#adblock;
		if (this.#init.agent) {
			message.codecKey = this.#init.agent.codecKey;
			message.slot = true;
			message.slots = this.#init.agent.slots;
		}
		// the hub: its worker sends a site's documents to the site's slot
		if (this.#sites) message.pooled = true;

		if (modules) {
			const first: ControllerModulesMessage = {
				directory: this.config.directory,
				modules,
			};
			port.postMessage({ [CONTROLLER_MODULES]: first });
		}
		this.serviceworker.postMessage({ [CONTROLLER_INIT]: message }, transfer);
		// what the pages' client hints carry before any page reported it
		if (!standby) this.#postClientHints();
	}
	/** Whether experimental server-side ready-state resuming (`PB_FLAG.SSR`) is enabled. */
	isQuickLoadEnabled(): boolean {
		return this.#quickLoad;
	}
	/**
	 * Enable or disable experimental ready-state resuming (`PB_FLAG.SSR`) live
	 * on all ShadowFrames and the Service Worker, keeping fast `/_pb` network
	 * asset bundling enabled.
	 */
	setQuickLoad(enabled: boolean): void {
		const next = Boolean(enabled);
		this.#quickLoad = next;
		for (const sf of this.#shadowFrames) {
			sf.setQuickLoad(next);
		}
		this.#postQuickLoad();
	}
	#postQuickLoad(): void {
		if (this.directOnly || !this.serviceworker || !this.config.directory) {
			return;
		}
		try {
			this.serviceworker.postMessage({
				'stomp:quick-load': {
					directory: this.config.directory,
					enabled: this.#quickLoad,
				},
			});
		} catch {
			// No active worker yet: the next handshake carries quickLoad.
		}
	}
	/**
	 * The worker answered a navigation to `routed` with no document (a 204,
	 * a download): the frame sent there stays where it is (Frame's
	 * `stayed`). The controller frame tells its host with `stayed`, whose
	 * RemoteFrames are sent there
	 */
	#navigationStayed(routed: string) {
		// a slot's agent: the hub has the frames
		if (this.#init.agent) {
			this.#init.agent.stayed?.(routed);
			return;
		}
		for (const frame of this.frames) frame.stayedAt(routed);
		this.dispatchEvent(new CustomEvent('stayed', { detail: routed }));
	}
	/** a proxied request completed: the host hears of it with its frame */
	async #reportRequest(info: RequestInfo) {
		// a slot's agent: the hub has the frames
		if (this.#init.agent) {
			this.#init.agent.request(info);
			return;
		}
		// a frame's document that failed: webNavigation's onErrorOccurred
		if (
			info.status === 0 &&
			info.error &&
			(info.destination === 'iframe' || info.destination === 'frame')
		)
			void this.#extensionHub.navigationFailed(info);
		// a worker's request is its creator's frame's (info.owner)
		const known = () => this.#clients.frame(info.client, info.owner);
		let frame = known();
		// a document's own request, and the subresources its head fetches,
		// are reported before the page has told us which frame it is in:
		// give that report a moment to arrive. Not without frames: the
		// controller frame relays every report to a host that owns them.
		// And once for a client that never tells (see ClientFrames)
		if (
			!frame &&
			info.client &&
			this.frames.length &&
			!this.#clients.silent(info.client)
		) {
			const deadline =
				Date.now() +
				(isDocumentDestination(info.destination)
					? ATTRIBUTION_WAIT_MS
					: SUBRESOURCE_WAIT_MS);
			while (!frame && Date.now() < deadline) {
				await sleep(50);
				frame = known();
			}
			if (!frame) this.#clients.silence(info.client);
		}
		// kept under the worker's own id too: the service worker
		// forgets who made a worker when it restarts
		if (frame && info.client && info.owner)
			this.#clients.attribute(info.client, frame);
		const event: RequestEvent = { ...info, frame };
		this.#onRequest?.(event);
		this.dispatchEvent(new CustomEvent('request', { detail: event }));
	}
	/** a site's passkey ceremony (its worker's, or a slot's worker's through its agent): the host asks the user */
	async #passkeyPrompt(
		request: PasskeyPrompt,
		port: MessagePort,
	): Promise<PasskeyAnswer | null> {
		const relay = this.#init.passkeyRelay;
		if (relay) return relay.prompt(request, port);
		const init = this.#init.passkeys;
		// nobody here to ask: the request ends as one the user declined
		if (!init) {
			port.close();
			return null;
		}
		return askHost(init, request, port, {
			frame: this.#clients.frame(request.client),
		});
	}
	/**
	 * the Web Store's page asks to install or remove an extension: the host
	 * shows Chrome's dialog, only while a click activated the page. Chrome
	 * shows its install dialog on any call; STomp asks the user only for
	 * one, so a page that calls on its own gets no dialog drawn over the
	 * host. The worker read the click when the page called (`gestured`,
	 * #extensionGesture), or (an older worker) it is read now.
	 */
	async #extensionPrompt(
		request: ExtensionPromptRequest,
	): Promise<ExtensionPromptAnswer> {
		if (
			request.gestured !== true &&
			!(await this.#extensionGesture(request.client))
		)
			return 'gesture';
		// a theme: Chrome installs it on the click and shows no dialog
		if (request.kind === 'theme') return 'accept';
		const relay = this.#init.extensionPromptRelay;
		if (relay) return relay(request);
		return this.extensions.prompt(request, this.#clients.frame(request.client));
	}
	/**
	 * whether a click activated the store's page `client` and the focus is
	 * in its frame. A click in the store's frame activates this document
	 * too: it is the frame's ancestor, or (the controller frame) a frame of
	 * its origin, which Chrome activates with it.
	 */
	async #extensionGesture(client: string): Promise<boolean> {
		return (
			!!navigator.userActivation?.isActive &&
			(await this.#passkeyFocused(client))
		);
	}
	/**
	 * whether the focus is in the page of the frame that shows the document
	 * `client`, a slot's (the site pool's ceremony focus check): the frame
	 * has it in the hub's page
	 */
	async #passkeyFocused(client: string): Promise<boolean> {
		if (this.#init.agent) return this.#init.agent.passkeyFocused(client);
		// the controller frame: its host's page has the frames
		const relay = this.#init.passkeyRelay?.focused;
		if (relay) return relay(client);
		const frame = this.#clients.frame(client);
		return (
			!!frame && document.hasFocus() && document.activeElement === frame.element
		);
	}
	/**
	 * a site's FedCM account chooser (its worker's, or a slot's worker's
	 * through its agent), drawn in this page over the document's frame, or
	 * by the host's page of the controller frame (src/controller/
	 * accountChooser.ts)
	 */
	#identityChooser(
		request: IdentityChooserRequest,
		port: MessagePort,
	): Promise<number> {
		const relay = this.#init.identityRelay;
		if (relay) return relay(request, port);
		return drawAccountChooser(
			this.#clients.frame(request.client)?.element ?? null,
			request,
			port,
		);
	}
	/** a site asks for a permission: the host's onPermissionRequest answers */
	async #askPermission(info: PermissionRequestInfo): Promise<boolean | null> {
		if (this.#init.agent) return this.#init.agent.permission(info);
		const ask = this.#init.onPermissionRequest;
		if (!ask) return null;
		try {
			const req: Parameters<typeof ask>[0] = {
				origin: info.origin,
				permission: info.permission,
				frame: this.#clients.frame(info.client),
			};
			if (info.client) req.client = info.client;
			const answer = await ask(req);
			return typeof answer === 'boolean' ? answer : null;
		} catch (error) {
			return null;
		}
	}
	/**
	 * Tell the worker what the browser's client hints carry that a worker
	 * cannot read (src/server/clientHints.ts): the pixel ratio and the media
	 * preferences, every window's; a `viewport` is the size of a frame
	 * about to navigate (its top-level navigation's viewport hints), and
	 * `colorScheme` the preference its document reads (frameColorScheme)
	 */
	#postClientHints(
		viewport?: [number, number],
		colorScheme?: 'light' | 'dark',
	) {
		const query = (text: string) => {
			try {
				return window.matchMedia(text).matches;
			} catch (error) {
				return false;
			}
		};
		const report: ClientHintsReport = {
			directory: this.config.directory,
			dpr: window.devicePixelRatio,
			colorScheme: colorScheme ?? this.#framesColorScheme(query),
			reducedMotion: query('(prefers-reduced-motion: reduce)')
				? 'reduce'
				: 'no-preference',
			reducedTransparency: query('(prefers-reduced-transparency: reduce)')
				? 'reduce'
				: 'no-preference',
		};
		if (viewport) {
			report.viewport = viewport;
			report.top = true;
		}
		try {
			this.serviceworker.postMessage({ [CLIENT_HINTS]: report });
		} catch (error) {
			// no worker yet: the pages report it themselves
		}
	}
	/**
	 * the preference this controller's documents read: its active frame's
	 * (a host sets a page's mode on the frame element, as Chrome's mode is
	 * every tab's), else this window's own
	 */
	#framesColorScheme(query: (text: string) => boolean): 'light' | 'dark' {
		const element = (this.activeTab ?? this.frames[0])?.element;
		if (element?.ownerDocument === document) return frameColorScheme(element);
		return query('(prefers-color-scheme: dark)') ? 'dark' : 'light';
	}
	/**
	 * @internal The size of a frame about to navigate (Frame.go, and the
	 * host's frames in isolation mode): what its navigation's viewport
	 * client hints name until its document reports its own, and the
	 * preference its document will read (its color scheme hint)
	 */
	reportViewport(
		width: number,
		height: number,
		colorScheme?: 'light' | 'dark',
	) {
		// once the controller has its address: a report names it
		if (width > 0 && height > 0)
			this.#hostReady.then(() =>
				this.#postClientHints(
					[Math.round(width), Math.round(height)],
					colorScheme,
				),
			);
	}
	/**
	 * A page's WebSocket handshake carries the jar's Cookie header for the
	 * socket's URL, HttpOnly cookies included, under the SameSite rules for
	 * the page's origin (its Origin header). The header is added here, in
	 * the controller's realm, so the page never holds it; without a worker
	 * to ask (not ready, an error) the handshake goes out without one.
	 * Rejects with HANDSHAKE_REFUSED when the built-in blocker's lists block
	 * the socket: the transport's host fails it without connecting.
	 */
	#handshakeHeaders = async (
		url: URL,
		given: RawHeaders,
		/** the service worker client of the document whose socket it is, when known */
		client?: string,
	): Promise<RawHeaders> => {
		// what Chrome's handshake carries besides: the user's languages, and a
		// request that no cache may answer. The transport's own client says
		// which encodings it takes (as on its HTTP requests), and offers no
		// permessage-deflate it could not speak
		// a context in a partition says so (SOCKET_PARTITION), for the jar
		let marked: RawHeaders[number] | undefined;
		const headers: RawHeaders = [];
		let hasAcceptLang = false;
		let hasPragma = false;
		let hasCacheControl = false;
		let origin: RawHeaders[number] | undefined;
		for (let i = 0; i < given.length; i++) {
			const header = given[i];
			const name = header[0];
			const nlen = name.length;
			let lower: string;
			if (nlen === 6) {
				if (name === 'origin' || name === 'Origin') lower = 'origin';
				else if (name === 'pragma' || name === 'Pragma') lower = 'pragma';
				else lower = name.toLowerCase();
			} else if (nlen === 13) {
				lower =
					name === 'cache-control' || name === 'Cache-Control'
						? 'cache-control'
						: name.toLowerCase();
			} else if (nlen === 15) {
				lower =
					name === 'accept-language' || name === 'Accept-Language'
						? 'accept-language'
						: name.toLowerCase();
			} else if (nlen === SOCKET_PARTITION.length) {
				lower =
					name === SOCKET_PARTITION ? SOCKET_PARTITION : name.toLowerCase();
			} else {
				headers.push(header);
				continue;
			}
			if (marked === undefined && lower === SOCKET_PARTITION) {
				marked = header;
				continue;
			}
			headers.push(header);
			if (lower === 'accept-language') hasAcceptLang = true;
			else if (lower === 'pragma') hasPragma = true;
			else if (lower === 'cache-control') hasCacheControl = true;
			else if (origin === undefined && lower === 'origin') origin = header;
		}
		// an extension's origin has no server: nothing of it goes out
		if (extensionOfHost(url.hostname)) throw new Error(HANDSHAKE_REFUSED);
		const languages = acceptLanguage(navigator.languages);
		if (languages && !hasAcceptLang)
			headers.push(['Accept-Language', languages]);
		if (!hasPragma) headers.push(['Pragma', 'no-cache']);
		if (!hasCacheControl) headers.push(['Cache-Control', 'no-cache']);
		const rpc = this.#rpc;
		if (!this.isReady || !rpc) return headers;
		// the built-in blocker (docs/adblock.md): a socket never passes the
		// service worker, where the engine is, so the worker is asked here,
		// beside the question for the cookies (one more message each way,
		// no wait of its own). A yes refuses the socket; no answer does not
		const socketReq: {
			url: string;
			source: string;
			client?: string;
		} = {
			url: url.href,
			source: origin && origin[1] !== 'null' ? origin[1] : '',
		};
		if (client) socketReq.client = client;
		const blocked =
			this.#adblock || this.#dnrExtensions.size || this.#extensionHub.any
				? rpc.call('socket', socketReq).catch(() => false)
				: false;
		// HSTS (src/server/hsts.ts): a ws: URL of a host the socket's
		// partition knows to be https only goes out as wss:, with the cookies
		// of that URL (Secure ones too), as Chrome upgrades the handshake. The
		// page's socket keeps its URL; serveTransport connects to the one the
		// field names. Asked only for a ws: URL of a name, and no answer
		// leaves it as it is
		let target = url;
		let isIpLiteral = false;
		if (url.protocol === 'ws:') {
			const h = url.hostname;
			const hLen = h.length;
			if (hLen > 0) {
				const h0 = h.charCodeAt(0);
				if (h0 === 91) {
					isIpLiteral = true;
				} else if (h0 >= 48 && h0 <= 57 && hLen >= 7) {
					const hLast = h.charCodeAt(hLen - 1);
					if (hLast >= 48 && hLast <= 57) {
						let dots = 0;
						let prevDot = false;
						let ok = true;
						for (let i = 1; i < hLen - 1; i++) {
							const c = h.charCodeAt(i);
							if (c === 46) {
								if (prevDot) {
									ok = false;
									break;
								}
								dots++;
								prevDot = true;
							} else if (c >= 48 && c <= 57) {
								prevDot = false;
							} else {
								ok = false;
								break;
							}
						}
						isIpLiteral = ok && dots === 3;
					}
				}
			}
		}
		if (url.protocol === 'ws:' && !isIpLiteral) {
			const hstsQuery: {
				url: string;
				origin?: string;
				partitionKey?: string;
				client?: string;
			} = { url: url.href };
			if (origin) hstsQuery.origin = origin[1];
			if (marked) hstsQuery.partitionKey = marked[1];
			if (client) hstsQuery.client = client;
			const upgraded = await rpc.call('hsts', hstsQuery).catch(() => null);
			if (typeof upgraded === 'string') {
				target = new URL(upgraded);
				headers.push([SOCKET_UPGRADE, target.href]);
			}
		}
		// no jar answer: a handshake without cookies
		const cookieQuery: {
			op: 'get';
			url: string;
			header: true;
			initiator?: string;
			partitionKey?: string;
		} = {
			op: 'get',
			url: target.href,
			header: true,
		};
		if (origin) cookieQuery.initiator = origin[1];
		if (marked) cookieQuery.partitionKey = marked[1];
		const cookie = rpc.call('cookies', cookieQuery).catch(() => null);
		if (await blocked) throw new Error(HANDSHAKE_REFUSED);
		const jar = await cookie;
		return typeof jar === 'string' && jar
			? [...headers, ['Cookie', jar]]
			: headers;
	};
	/**
	 * Whether a page of `origin` may open a WebTransport session to `url`:
	 * a session never passes the service worker either, so the built-in
	 * blocker is asked as for a WebSocket (docs/adblock.md). No answer lets
	 * it go
	 */
	#admitSession = async (
		url: URL,
		origin: string,
		client?: string,
	): Promise<boolean> => {
		if (extensionOfHost(url.hostname)) return false;
		if (
			(!this.#adblock &&
				!this.#dnrExtensions.size &&
				!this.#extensionHub.any) ||
			!this.isReady ||
			!this.#rpc
		)
			return true;
		const wtSocketReq: {
			url: string;
			source: string;
			type: 'webtransport';
			client?: string;
		} = {
			url: url.href,
			source: origin === 'null' ? '' : origin,
			type: 'webtransport',
		};
		if (client) wtSocketReq.client = client;
		const blocked = await this.#rpc
			.call('socket', wtSocketReq)
			.catch(() => false);
		return !blocked;
	};
	/** the transport chose its carrier (in the worker, or in this page) */
	#carrierChosen = (info: CarrierInfo) => {
		this.carrier = info;
		this.dispatchEvent(new CustomEvent('carrier', { detail: info }));
	};
	/** resolves once the service worker has created a server for this controller */
	async wait(timeoutMs = 15000): Promise<void> {
		// a worker the browser stopped answers once something starts it
		if (this.lastHandshake && !this.isReady) this.#wake();
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || this.isReady) {
			await this.#ready;
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let wakeTimer1: ReturnType<typeof setTimeout> | undefined;
		let wakeTimer2: ReturnType<typeof setTimeout> | undefined;
		if (!this.directOnly) {
			wakeTimer1 = setTimeout(() => {
				if (!this.isReady && !this.#closed) this.#wake();
			}, 1200);
			wakeTimer2 = setTimeout(() => {
				if (!this.isReady && !this.#closed) this.#wake();
			}, 2500);
		}
		try {
			await Promise.race([
				this.#ready,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						this.close();
						reject(
							new Error(
								`StompController.wait() timed out after ${timeoutMs} ms`,
							),
						);
					}, timeoutMs);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			if (wakeTimer1 !== undefined) clearTimeout(wakeTimer1);
			if (wakeTimer2 !== undefined) clearTimeout(wakeTimer2);
		}
	}
	/** a hook that threw in a realm, or a hook URL that failed: callback and `hookerror` event */
	#reportHookError(info: HookErrorInfo, frame: Frame | null) {
		this.hookErrors.push(info);
		this.#init.onHookError?.(info, frame);
		this.dispatchEvent(
			new CustomEvent('hookerror', { detail: { info, frame } }),
		);
	}
	/**
	 * Mint a MessagePort served by this controller's transport (and its
	 * transport worker when worker-hosted). Pass the port or this controller
	 * directly as `ControllerInit.transport` on another StompController to
	 * share one transport worker and Wisp session across controllers.
	 */
	shareTransport(): MessagePort {
		const channel = new MessageChannel();
		this.serveSharedPort(
			channel.port1,
			this.#handshakeHeaders,
			this.#admitSession,
		);
		return channel.port2;
	}
	/**
	 * Returns a `ProxyTransport` backed by this controller's transport (and its
	 * transport worker when worker-hosted), suitable for passing directly into
	 * `createDirectLoader({ transport: controller.directTransport() })`.
	 */
	directTransport(options?: {
		transparentDomains?: string[];
		wisp?: string;
	}): ProxyTransport {
		const base: ProxyTransport = new RemoteTransport(this.shareTransport());
		const domains = options?.transparentDomains;
		const wispUrl = options?.wisp ?? this.#wispUrl;
		if (
			Array.isArray(domains) &&
			domains.length > 0 &&
			typeof wispUrl === 'string' &&
			wispUrl
		) {
			return new TransparentHttpTransport(base, {
				wisp: wispUrl,
				domains,
			});
		}
		return base;
	}
	/**
	 * Returns this controller's compiled `core.wasm` module once loaded, so a
	 * `DirectLoader` or `@sysce/stomp/rewriter` can reuse it without
	 * re-fetching or recompiling WASM.
	 */
	async getWasmModule(): Promise<WebAssembly.Module | undefined> {
		const compiled = await this.#compiledNow();
		return compiled.core;
	}
	/** @internal serve a sibling StompController's port through this controller's transport */
	serveSharedPort(
		port: MessagePort,
		decorate: DecorateHandshake,
		admit: AdmitSession,
	): void {
		if (this.#closed) {
			port.close();
			return;
		}
		const serveNow = () => {
			if (this.#closed) {
				port.close();
				return;
			}
			const worker = this.#worker;
			if (worker && 'serveDecorated' in worker) {
				const asked = new MessageChannel();
				answerDecorate(asked.port2, decorate, admit);
				worker.serveDecorated(port, asked.port1);
			} else if (worker) {
				worker.servePort(port, decorate, admit);
			} else {
				serveTransport(port, () => this.transport, decorate, admit);
			}
		};
		void this.#hostReady.then(serveNow, () => port.close());
	}
	/**
	 * Hot-swap the transport; in-flight requests finish on the old one. The
	 * argument matches `transportHost`: a TransportDescriptor for a
	 * worker-hosted transport (the worker imports and constructs it), a
	 * ProxyTransport instance for a page-hosted one; the other kind is a
	 * TypeError.
	 */
	async setTransport(
		transport: ProxyTransport | TransportDescriptor,
	): Promise<void> {
		await this.#hostReady;
		if (isTransportDescriptor(transport)) {
			if (!this.#worker)
				throw new TypeError(
					'Stomp: this controller hosts its transport in the page; setTransport() takes a ProxyTransport instance',
				);
			const firstOpt = transport.options?.[0] as { wisp?: unknown } | undefined;
			if (typeof firstOpt?.wisp === 'string' && firstOpt.wisp) {
				this.#wispUrl = firstOpt.wisp;
			}
			const shared = withSharedWorker(
				resolvedModule(transport, this.directory.href),
				location.href,
			);
			await this.#worker.setTransport(shared.descriptor, shared.transfer);
		} else {
			if (this.#worker)
				throw new TypeError(
					'Stomp: this controller hosts its transport in a worker; setTransport() takes a TransportDescriptor',
				);
			this.transport = transport;
		}
	}
	/**
	 * A call to the service worker that a restart of it does not lose. The
	 * browser stops a worker nothing has reached for half a minute, and one
	 * that starts again knows no controller: it asks for a handshake, which
	 * is a new channel, and a call still waiting on the old one fails
	 * ("Service worker replaced"). It is made again on the channel that took
	 * its place, so a host's navigation after a page sat idle is carried
	 * through. A stopped worker hears nothing on a port, so a message goes
	 * with every call (SW_WAKE): that starts it.
	 */
	#wake() {
		if (this.directOnly || !this.serviceworker) return;
		try {
			this.serviceworker.postMessage({ [SW_WAKE]: true });
		} catch (error) {
			// a worker that is gone for good: the registration's next one
			// asks for the handshake itself
		}
	}
	/**
	 * Every KEEPALIVE_MS, on a worker's clock: the service worker hears from
	 * this controller, so the browser does not stop it while a controller is
	 * alive. It stops one nothing reached for 30 seconds, whatever the page
	 * shows, runs or holds open (measured: a visible tab, a hidden one, a
	 * page with a timer, a page with an open WebSocket), and the first thing
	 * a page or its host did after sitting idle then paid for a worker start
	 * and a handshake. A message and nothing else: no request, nothing per
	 * frame, and no event kept open (a worker with an event in progress
	 * keeps its successor waiting). One that finds the worker stopped anyway
	 * (the tab was frozen, the machine slept) starts it, and it asks for the
	 * handshake before anybody needs it.
	 */
	/**
	 * Tear down this controller's workers, ports and timers so the host can
	 * replace it (for example when switching profiles live without reloading).
	 */
	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.isReady = false;
		try {
			this.#abort.abort();
		} catch {
			// Ignore abort listener errors during close.
		}
		try {
			this.#extensionHub.close();
		} catch {
			// Ignore extension hub close errors during close.
		}
		if (this.#clockTimer !== undefined) {
			clearInterval(this.#clockTimer);
			this.#clockTimer = undefined;
		}
		try {
			this.#clock?.terminate();
		} catch {
			// Ignore clock worker terminate errors during close.
		}
		this.#clock = undefined;
		this.#dropStandby(false);
		this.#rpc?.call('retire', undefined).catch(() => {});
		try {
			this.#rpc?.abort('Controller closed');
		} catch {
			// Ignore rpc abort errors during close.
		}
		this.#rpc = undefined;
		this.#stopServing?.();
		this.#stopServing = undefined;
		try {
			this.#port?.close();
		} catch {
			// Ignore port close errors during close.
		}
		this.#port = undefined;
		if (this.#worker instanceof TransportWorker) {
			try {
				this.#worker.goodbye();
			} catch {
				// Ignore goodbye errors during close.
			}
			try {
				this.#worker.terminate();
			} catch {
				// Ignore transport worker terminate errors during close.
			}
			this.#worker = undefined;
		}
		for (const port of this.#adblockPorts.values()) {
			try {
				port.close();
			} catch {
				// adblock port already closed
			}
		}
		this.#adblockPorts.clear();
		this.#closeShadowBlocker();
		for (const worker of this.#serviceWorkers.values()) {
			try {
				worker.terminate();
			} catch {
				// worker already terminated
			}
		}
		this.#serviceWorkers.clear();
		if (this.#rewriteWorkers instanceof RewriteWorkers) {
			this.#rewriteWorkers.terminate();
			this.#rewriteWorkers = undefined;
		}
		for (const sf of this.#shadowFrames.slice()) {
			try {
				sf.dispose();
			} catch {
				// Ignore ShadowFrame disposal errors during controller close.
			}
		}
		this.#shadowFrames.length = 0;
		this.#shadowSchemeObserver?.disconnect();
		this.#shadowSchemeObserver = null;
		if (this.#shadowSchemeMql && this.#shadowSchemeListener) {
			try {
				this.#shadowSchemeMql.removeEventListener(
					'change',
					this.#shadowSchemeListener,
				);
			} catch {
				// Ignore matchMedia cleanup errors.
			}
		}
		this.#shadowSchemeMql = null;
		this.#shadowSchemeListener = null;
		if (this.#shadowPool) {
			this.#shadowPool.dispose();
			this.#shadowPool = null;
		}
		this.#modules = null;
		this.#blockerHeld = undefined;
		this.#compiled = null;
		this.frames.length = 0;
		this.#directCookies.clear();
		this.#directCookieCreated.clear();
		this.#shadowMemCache.clear();
		this.#shadowMemCacheBytes = 0;
		this.#shadowInflight.clear();
		this.#shadowPrefetchHtml.clear();
		this.#shadowDiskCachePromise = null;
		if (this.#directCookiesDb) {
			try {
				this.#directCookiesDb.close();
			} catch {
				// Ignore close errors during teardown.
			}
			this.#directCookiesDb = null;
		}
		this.#directCookiesReady = null;
		if (this.id) releaseControllerId(this.id);
		releaseProfile();
	}
	/** Alias for `close()` to fully tear down all workers, frames, ports, and listeners. */
	dispose(): void {
		this.close();
	}
	/**
	 * Close this controller and unregister the STomp Service Worker for its
	 * scope so it consumes zero CPU/RAM.
	 */
	async unregisterServiceWorker(): Promise<boolean> {
		const reg = this.#registration;
		this.close();
		let removed = false;
		if (reg) {
			try {
				removed = await reg.unregister();
			} catch {
				// Ignore errors if already unregistered.
			}
			this.#registration = undefined;
		}
		const swept = await StompController.unregisterServiceWorker(this.directory);
		return removed || swept;
	}
	#keepAlive = () => {
		if (this.#closed || this.directOnly) return;
		if (this.lastHandshake) this.#wake();
		this.#sites?.tick();
	};
	async #call<Method extends keyof SWbound>(
		method: Method,
		args: SWbound[Method][0],
	): Promise<SWbound[Method][1]> {
		if (this.directOnly) {
			throw new Error(
				`StompController: "${String(method)}" requires a service worker (disabled in direct-only mode)`,
			);
		}
		if (this.#closed) {
			throw new Error('Controller closed');
		}
		for (let attempt = 0; ; attempt++) {
			this.#wake();
			await this.#ready;
			if (this.#closed) {
				throw new Error('Controller closed');
			}
			const rpc = this.#rpc;
			if (!rpc) {
				if (attempt >= 3) {
					throw new Error('Controller closed');
				}
				this.#expectHandshake();
				continue;
			}
			try {
				return await rpc.call(method, args, [], 20_000);
			} catch (error) {
				// the channel is still the one the call went out on: the worker
				// itself refused
				if (this.#closed || attempt >= 3 || (rpc === this.#rpc && this.isReady))
					throw error;
			}
		}
	}
	/**
	 * The extensions' declarativeNetRequest rules in the service worker
	 * (docs/extensions-dnr.md): `{ op: 'install', extension }` compiles an
	 * extension's rulesets and answers Chrome's install warnings, `{ op:
	 * 'call', id, method, args }` makes one of its chrome.declarativeNetRequest
	 * calls, `{ op: 'uninstall', id }` drops it and `{ op: 'stats' }` reads
	 * what matching costs per request. The extensions layer drives it; the
	 * rules live in this worker only (they are installed again with the
	 * extension after it restarts)
	 */
	async dnr(command: DnrCommand): Promise<unknown> {
		const result = await this.#call('dnr', command);
		// (sockets never pass the worker: they are asked about while any extension has rules)
		if (command.op === 'install') this.#dnrExtensions.add(command.extension.id);
		if (command.op === 'uninstall') this.#dnrExtensions.delete(command.id);
		return result;
	}
	/** the extensions with declarativeNetRequest rules in the worker */
	#dnrExtensions = new Set<string>();
	/** @internal a RemoteController's call of the extensions' hub (frame.ts) */
	extensionCall(call: string, args: unknown[]): Promise<unknown> {
		return this.#extensionCall(call, args).catch((error: unknown) => {
			throw codedError(error);
		});
	}
	#extensionCall(call: string, args: unknown[]): Promise<unknown> {
		const hub = this.#extensionHub;
		switch (call) {
			case 'command':
				return hub.ready.then(() => hub.command(args[0] as ExtensionCommand));
			case 'actionState':
				return hub.actionState(args[0] as string, args[1] as number | null);
			case 'actions':
				return hub.actions(args[0] as number | null);
			case 'click':
				return hub.click(args[0] as string, args[1] as number | null);
			case 'toolbar':
				return hub.toolbarCall(args[0] as ToolbarCall, args[1] as unknown[]);
			case 'dispatch':
				return hub.dispatch(
					args[0] as string,
					args[1] as string,
					args[2] as unknown[],
				);
			case 'menus':
				return hub.menus(args[0] as string);
			case 'place':
				hub.place(args[0] as string, args[1] as number);
				return Promise.resolve();
			case 'tabEvent':
				return hub.tabEvent(args[0] as TabEvent);
			case 'expectPopup':
				return hub.expectPopup(
					args[0] as string,
					args[1] as number | null,
					args[2] as string,
				);
			case 'expect':
				hub.expect(args[0] as string, args[1] as number);
				return Promise.resolve();
			default:
				return Promise.reject(new Error(`${call} is not an extensions call`));
		}
	}
	/**
	 * A frame is sent to `url` (its go()): the worker gives the main frame's
	 * request the frame's tab id (declarativeNetRequest). For Frame.
	 * @internal
	 */
	expectNavigation(frame: Frame, url: string) {
		if (this.#extensionHub.any)
			this.#extensionHub.expect(url, this.tabIdOf(frame));
	}
	/**
	 * The host reloads `frame` (Frame.reload): its next document is a
	 * reload of the browser's, not of its page's.
	 * @internal
	 */
	tabReloading(frame: Frame) {
		this.#tabFeed?.reloading(frame);
	}
	/** the tab id the extensions know a frame by */
	tabIdOf(frame: Frame): number {
		let id = this.#tabIds.get(frame);
		if (id === undefined) this.#tabIds.set(frame, (id = this.#nextTab++));
		return id;
	}
	/** the frames as the extensions' tabs */
	#extensionTabs(): HubTabs {
		return (this.#tabFeed = framesAsTabs<Frame>({
			frames: () => this.frames,
			closed: (frame) => {
				const idx = this.frames.indexOf(frame);
				if (idx !== -1) this.frames.splice(idx, 1);
			},
			active: () => this.activeTab,
			activate: (frame) => {
				this.activeTab = frame;
			},
			tabIdOf: (frame) => this.tabIdOf(frame),
			frameOf: (client) => this.#clients.frame(client),
			isTop: (frame, client) => frame.lastNavigate?.client === client,
			frameIdOf: (client) => this.#call('extensions', { op: 'frame', client }),
			sameFrame: (next, previous) => {
				if (this.#extensionHub.any)
					this.#call('extensions', {
						op: 'sameFrame',
						client: next,
						previous,
					}).catch(() => {});
			},
			open: this.#init.onOpen,
			request: (url) => {
				const change: ExtensionsChange = { type: 'tab', url };
				this.extensions.changed(change);
				this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
			},
			events: (event) => {
				void this.#extensionHub.tabEvent(event).catch(() => {});
			},
		}));
	}
	/** replace the request rules the service worker applies (see ControllerInit.rules) */
	async setRules(rules: RequestRule[]): Promise<void> {
		this.#rules = rules;
		this.#sites?.apply('rules', rules);
		await this.#ready;
		await this.#call('rules', rules);
	}
	/**
	 * Per-site shields (the demo's content-blocker UI, docs/adblock.md):
	 * `get(host)` reads a host's state (the defaults when it has none),
	 * `set(host, patch)` changes it and pushes the whole set to the worker,
	 * `all()` is every entry (to persist), `replace(list)` sets them all.
	 */
	get shields(): Shields {
		return this.#shields;
	}
	/**
	 * The blocker's default filter lists (docs/adblock.md), for a host UI to
	 * show as toggle rows (the demo's Filter Lists editor): the list objects
	 * with their `name`, `url`, `trusted` and `format`, untouched by
	 * `setAdblockLists`. Empty when the host turned the blocker off.
	 */
	adblockDefaults(): AdblockList[] {
		return this.#adblockBase
			? this.#adblockBase.lists.map((l) => ({ ...l }))
			: [];
	}
	/**
	 * The filter lists the blocker is serving now: the defaults, or what
	 * `setAdblockLists` last set (an inline list among them is the custom-filters
	 * editor's text). Empty when the blocker is off.
	 */
	getAdblockLists(): AdblockList[] {
		return this.#adblock ? this.#adblock.lists.map((l) => ({ ...l })) : [];
	}
	#openShadowBlockerPort(): Promise<MessagePort | null> {
		if (!this.#adblock || !this.config.directory) return Promise.resolve(null);
		return this.#ready.then(
			() => {
				if (!this.#adblock || !this.config.directory) return null;
				const ch = new MessageChannel();
				try {
					this.serviceworker.postMessage(
						{
							[BLOCKER_SERVE]: {
								directory: this.config.directory,
							} satisfies BlockerServeMessage,
						},
						[ch.port2],
					);
					return ch.port1;
				} catch {
					try {
						ch.port1.close();
					} catch {
						// port1 already transferred or closed
					}
					try {
						ch.port2.close();
					} catch {
						// port2 already transferred or closed
					}
					return null;
				}
			},
			() => null,
		);
	}
	#getShadowBlocker(): BlockerLike | null {
		if (!this.#adblock || !this.config.directory) return null;
		if (this.directOnly) {
			if (!this.#directBlocker) {
				const init = this.#adblock;
				this.#directBlocker = new Blocker(
					init,
					(url) => fetch(url),
					() =>
						this.#blockerHeld
							? Promise.resolve(this.#blockerHeld)
							: this.#compileModules(['blocker']).then(async () => {
									if (this.#blockerHeld) return this.#blockerHeld;
									const bytes = this.#modules?.blocker;
									if (!bytes) return null;
									try {
										const module = await compileModule(bytes);
										this.#blockerHeld = module;
										return module;
									} catch {
										return null;
									}
								}),
				);
			}
			return this.#directBlocker;
		}
		if (!this.#shadowBlocker) {
			const rb = new RemoteBlocker();
			rb.renew = () => this.#openShadowBlockerPort();
			this.#shadowBlocker = rb;
			void this.#openShadowBlockerPort().then((port) => {
				if (this.#shadowBlocker !== rb || !port) {
					port?.close();
					return;
				}
				this.#shadowBlockerPort?.close();
				this.#shadowBlockerPort = port;
				rb.bind(port);
			});
		}
		return this.#shadowBlocker;
	}
	#scheduleShadowBlockerWarmup(): void {
		if (
			this.#closed ||
			!this.#adblock ||
			!this.config.directory ||
			this.#shadowBlockerWarmTimer !== null
		) {
			return;
		}
		if (this.directOnly ? this.#directBlocker : this.#shadowBlocker) return;
		this.#shadowBlockerWarmTimer = setTimeout(() => {
			this.#shadowBlockerWarmTimer = null;
			if (!this.#closed && this.#adblock) {
				this.#getShadowBlocker();
			}
		}, 3000);
	}
	/**
	 * Toggle Remote worker mode on a live controller. Cosmetic filtering
	 * (`setCosmeticCss`) continues using the deferred browser-side blocker
	 * when `adblock` is enabled.
	 */
	setRemoteMode(enabled: boolean): void {
		const next = Boolean(enabled);
		if (this.#remoteMode === next) return;
		this.#remoteMode = next;
		if (!next && this.directOnly && this.#adblock) {
			this.#scheduleShadowBlockerWarmup();
		}
	}
	#peekReadyShadowBlocker(): BlockerLike | null {
		if (!this.#adblock || !this.config.directory) return null;
		const blocker = this.directOnly ? this.#directBlocker : this.#shadowBlocker;
		if (!blocker) {
			this.#scheduleShadowBlockerWarmup();
			return null;
		}
		return blocker.ready ? blocker : null;
	}
	#closeShadowBlocker(): void {
		if (this.#shadowBlockerWarmTimer !== null) {
			clearTimeout(this.#shadowBlockerWarmTimer);
			this.#shadowBlockerWarmTimer = null;
		}
		for (const entry of this.#hotWebSockets.values()) {
			if (entry.timer !== null) clearTimeout(entry.timer);
			entry.timer = null;
			try {
				entry.closeFn(1000, 'controller closed');
			} catch {
				// ignore close errors on teardown
			}
		}
		this.#hotWebSockets.clear();
		this.#shadowBlocker = null;
		this.#shadowBlockerPort?.close();
		this.#shadowBlockerPort = null;
		this.#directBlocker = null;
	}
	#shadowShieldsAllow(sourceUrl: string): boolean {
		if (!this.#adblock) return false;
		if (!sourceUrl || sourceUrl === 'about:blank') return true;
		const host = fastLowerHost(sourceUrl);
		if (!host) return true;
		const shields = this.#shields;
		if (!shields) return true;
		const state = shields.get(host);
		if (state?.enabled === false || state?.mode === 'allow') return false;
		return true;
	}
	async #shadowBlockerDecide(
		resUrl: string,
		sourceUrl: string,
		destination: RequestDestination,
		method = 'GET',
	): Promise<Decision | null> {
		if (!this.#adblock || !this.#shadowShieldsAllow(sourceUrl)) return null;
		const blocker = this.#peekReadyShadowBlocker();
		if (!blocker) return null;
		try {
			let firstParty = false;
			if (sourceUrl && sourceUrl !== 'about:blank') {
				const resHost = fastLowerHost(resUrl);
				const srcHost = fastLowerHost(sourceUrl);
				firstParty =
					resHost !== null && srcHost !== null && resHost === srcHost;
			}
			return await blocker.decide({
				url: resUrl,
				source: sourceUrl && sourceUrl !== 'about:blank' ? sourceUrl : resUrl,
				destination,
				method: fastUpperMethod(method),
				navigation: false,
				topLevel: false,
				ping: destination === 'report',
				firstParty,
			});
		} catch {
			// Fail open on RPC error so normal fetches keep working.
			return null;
		}
	}
	/**
	 * Toggle or reconfigure the built-in blocker at runtime. Passing `false`
	 * turns the blocker off immediately; passing `true` or an `AdblockOptions`
	 * object enables or reconfigures it (lazily fetching `blocker.wasm` if the
	 * controller booted with `adblock: false`) and swaps it in live.
	 */
	async setAdblock(adblock: boolean | AdblockOptions): Promise<AdblockApplied> {
		if (this.directOnly) {
			if (adblock === false) {
				this.#adblock = null;
				this.#adblockBase = null;
				delete this.config.adblock;
				this.#closeShadowBlocker();
				return { applied: 'off' };
			}
			const next = resolveAdblockOptions(
				adblock,
				new URL(
					assetName(this.config.assets, 'adblockResources'),
					this.directory,
				).href,
				new URL(
					`${assetName(this.config.assets, 'adblockSnapshot')}?${ADBLOCK_SNAPSHOT}`,
					this.directory,
				).href,
			);
			if (!next) {
				this.#adblock = null;
				this.#adblockBase = null;
				delete this.config.adblock;
				this.#closeShadowBlocker();
				return { applied: 'off' };
			}
			this.#adblock = next;
			this.#adblockBase = next;
			this.config.adblock = true;
			if (this.#directBlocker) void this.#directBlocker.reconfigure(next);
			else if (!this.#remoteMode && this.#localShadowFrames > 0) {
				this.#getShadowBlocker();
			}
			return { applied: 'live' };
		}
		if (adblock === false) {
			this.#adblock = null;
			this.#adblockBase = null;
			delete this.config.adblock;
			this.#sites?.apply('adblock', { init: null });
			for (const [id, port] of this.#adblockPorts) {
				try {
					port.postMessage({ type: 'mode', enabled: false, mode: 'block' });
				} catch {
					this.#adblockPorts.delete(id);
				}
			}
			this.#closeShadowBlocker();
			await this.#ready;
			await this.#call('adblock', { init: null });
			return { applied: 'off' };
		}
		const next = resolveAdblockOptions(
			adblock,
			new URL(assetName(this.config.assets, 'adblockResources'), this.directory)
				.href,
			new URL(
				`${assetName(this.config.assets, 'adblockSnapshot')}?${ADBLOCK_SNAPSHOT}`,
				this.directory,
			).href,
		);
		if (!next) return { applied: 'off' };
		this.#adblock = next;
		this.#adblockBase = next;
		this.config.adblock = true;
		if (!this.#modules?.blocker && !this.#init.agent) {
			await this.#compileModules(['blocker']);
			if (!this.#modules?.blocker) {
				this.#adblock = null;
				this.#adblockBase = null;
				delete this.config.adblock;
				return { applied: 'off' };
			}
		}
		this.#sites?.apply('adblock', { init: next });
		for (const [id, port] of this.#adblockPorts) {
			try {
				port.postMessage({
					type: 'mode',
					enabled: true,
					mode: next.mode ?? 'block',
					maxSlots: next.maxSlots ?? 4,
					lazyMount: !!next.lazyMount,
				});
			} catch {
				this.#adblockPorts.delete(id);
			}
		}
		await this.#ready;
		await this.#call('adblock', { init: next });
		return { applied: 'live' };
	}
	/**
	 * Replace the built-in blocker's filter lists at runtime (docs/adblock.md
	 * "Changing the lists"): the service worker rebuilds the engine and swaps it
	 * in once compiled, keeping the old lists serving in between, so the change
	 * is live. An inline list (`{ filters, ... }`) compiles the custom-filters
	 * editor's own rules. The lists travel with every later handshake too, so a
	 * worker that restarts rebuilds from them. Returns `'live'` when the blocker
	 * is on to apply them, `'off'` when the host turned it off.
	 */
	async setAdblockLists(
		lists: (string | AdblockList)[],
	): Promise<AdblockApplied> {
		if (!this.#adblock) return { applied: 'off' };
		this.#adblock = withAdblockLists(this.#adblock, lists);
		this.#sites?.apply('adblock', { init: this.#adblock });
		await this.#ready;
		await this.#call('adblock', { init: this.#adblock });
		return { applied: 'live' };
	}
	/**
	 * Re-fetch and recompile the blocker's current lists (the demo's "Update
	 * lists" button): the engine is rebuilt even when the stored one for these
	 * exact lists is still fresh. `'off'` when the blocker is off.
	 */
	async refreshAdblockLists(): Promise<AdblockApplied> {
		if (!this.#adblock) return { applied: 'off' };
		this.#sites?.apply('adblock', { init: this.#adblock, refresh: true });
		await this.#ready;
		await this.#call('adblock', { init: this.#adblock, refresh: true });
		return { applied: 'live' };
	}
	/** drop every entry of the service worker's HTTP cache */
	async clearCache(): Promise<void> {
		this.#shadowMemCache.clear();
		this.#shadowMemCacheBytes = 0;
		this.#shadowInflight.clear();
		this.#shadowPrefetchHtml.clear();
		this.#shadowDiskCachePromise = null;
		if (typeof caches !== 'undefined') {
			void caches.delete('stomp-shadow-http-v1').catch(() => {});
		}
		this.#shadowDiskCachePromise = null;
		if (this.directOnly) return;
		this.#sites?.apply('clearCache', undefined);
		await this.#ready;
		await this.#call('clearCache', undefined);
	}
	/** @internal the service worker's passkey store (the controller frame asks for its host) */
	async passkeyCommand(
		command: PasskeyCommand,
	): Promise<PasskeyInfo[] | boolean | null> {
		await this.#ready;
		// (the site pool: every slot's worker keeps them in this one's store)
		return this.#call('passkeys', command);
	}
	/**
	 * @internal A command to the jar, from `cookies` or from the controller
	 * frame of a RemoteController (src/controller/frame.ts), with what a
	 * change of the jar means for the site pool's slots either way
	 */
	async cookieCommand(command: CookieCommand): Promise<CookieResult> {
		if (this.directOnly) {
			await this.#ensureDirectCookiesLoaded();
			return await this.#directCookieCommand(command);
		}
		await this.#ready;
		const result = await this.#call('cookies', command);
		// the site pool: the slots' documents keep what they read of the jar
		if (this.#sites && (command.op === 'clear' || command.op === 'set'))
			this.#jarChanged();
		// and the device ids of a cleared host's origins, which each slot's
		// worker keeps for the documents it served
		if (command.op === 'clear')
			await this.#sites?.apply('forgetDeviceIds', command.origin);
		return result;
	}
	#directCookieId(domain: string, path: string, name: string): string {
		// Match cookieID() in src/server/Cookies.ts so SW and worker mode share records.
		const isPlain = (s: string): boolean => {
			for (let i = 0; i < s.length; i++) {
				const c = s.charCodeAt(i);
				if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
					return false;
			}
			return true;
		};
		if (isPlain(domain) && isPlain(path) && isPlain(name)) {
			return `"${domain}"@@"${path}"@@"${name}"`;
		}
		return `${JSON.stringify(domain)}@@${JSON.stringify(path)}@@${JSON.stringify(name)}`;
	}
	#openDirectCookieDB(): Promise<IDBDatabase | null> {
		if (this.#directCookiesDb) return Promise.resolve(this.#directCookiesDb);
		if (typeof indexedDB === 'undefined') return Promise.resolve(null);
		return new Promise((resolve) => {
			let request: IDBOpenDBRequest;
			try {
				request = indexedDB.open(storeName(JAR_DATABASE), 2);
			} catch {
				resolve(null);
				return;
			}
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains(JAR_STORE)) {
					const store = db.createObjectStore(JAR_STORE, { keyPath: 'id' });
					store.createIndex('domain', 'domain');
					store.createIndex('name', 'name');
				}
			};
			request.onerror = () => resolve(null);
			request.onblocked = () => resolve(null);
			request.onsuccess = () => {
				const db = request.result;
				db.onversionchange = () => {
					try {
						db.close();
					} catch {
						// Ignore close errors during version change.
					}
					if (this.#directCookiesDb === db) {
						this.#directCookiesDb = null;
					}
				};
				db.onclose = () => {
					if (this.#directCookiesDb === db) {
						this.#directCookiesDb = null;
					}
				};
				this.#directCookiesDb = db;
				resolve(db);
			};
		});
	}
	#persistDirectCookieOps(
		ops: Array<
			| { op: 'put'; value: Record<string, unknown> }
			| { op: 'delete'; id: string }
			| { op: 'clear' }
		>,
	): Promise<void> {
		if (!ops.length) return Promise.resolve();
		const db = this.#directCookiesDb;
		if (!db) return Promise.resolve();
		return new Promise((resolve) => {
			try {
				const tx = db.transaction(JAR_STORE, 'readwrite');
				const store = tx.objectStore(JAR_STORE);
				for (const item of ops) {
					if (item.op === 'put') store.put(item.value);
					else if (item.op === 'delete') store.delete(item.id);
					else store.clear();
				}
				tx.oncomplete = () => resolve();
				tx.onerror = () => resolve();
				tx.onabort = () => resolve();
			} catch {
				resolve();
			}
		});
	}
	#ensureDirectCookiesLoaded(): Promise<void> {
		this.#directCookiesReady ??= (async () => {
			const db = await this.#openDirectCookieDB();
			if (!db || !db.objectStoreNames.contains(JAR_STORE)) return;
			const records = await new Promise<unknown[]>((resolve) => {
				try {
					const tx = db.transaction(JAR_STORE, 'readonly');
					const req = tx.objectStore(JAR_STORE).getAll();
					req.onsuccess = () =>
						resolve(Array.isArray(req.result) ? req.result : []);
					req.onerror = () => resolve([]);
				} catch {
					resolve([]);
				}
			});
			const now = Date.now();
			const expiredOps: Array<{ op: 'delete'; id: string }> = [];
			for (const raw of records) {
				if (!raw || typeof raw !== 'object') continue;
				const rec = raw as {
					id?: unknown;
					name?: unknown;
					value?: unknown;
					domain?: unknown;
					hostOnly?: unknown;
					path?: unknown;
					secure?: unknown;
					httpOnly?: unknown;
					sameSite?: unknown;
					partitioned?: unknown;
					partitionKey?: unknown;
					expires?: unknown;
					created?: unknown;
				};
				if (rec.partitioned && rec.partitionKey) continue;
				if (
					typeof rec.name !== 'string' ||
					typeof rec.domain !== 'string' ||
					typeof rec.path !== 'string'
				) {
					continue;
				}
				if (typeof rec.expires === 'number' && rec.expires <= now) {
					if (typeof rec.id === 'string') {
						expiredOps.push({ op: 'delete', id: rec.id });
					}
					continue;
				}
				const domain = rec.domain.toLowerCase();
				const key = `${domain}\0${rec.path}\0${rec.name}`;
				if (this.#directCookies.has(key)) continue;
				const sameSite =
					rec.sameSite === 'strict' ||
					rec.sameSite === 'none' ||
					rec.sameSite === 'lax'
						? rec.sameSite
						: 'lax';
				this.#directCookies.set(key, {
					name: rec.name,
					value: typeof rec.value === 'string' ? rec.value : '',
					domain,
					path: rec.path,
					expires:
						typeof rec.expires === 'number' &&
						Number.isFinite(rec.expires) &&
						Math.abs(rec.expires) <= 8.64e15
							? cachedIsoString(rec.expires)
							: null,
					secure: Boolean(rec.secure),
					httpOnly: Boolean(rec.httpOnly),
					sameSite,
					hostOnly: Boolean(rec.hostOnly),
				});
				this.#directCookieCreated.set(
					key,
					typeof rec.created === 'number' ? rec.created : now,
				);
			}
			if (expiredOps.length > 0) {
				void this.#persistDirectCookieOps(expiredOps);
			}
		})();
		return this.#directCookiesReady;
	}
	async #directCookieCommand(command: CookieCommand): Promise<CookieResult> {
		const now = Date.now();
		const hostMatches = (host: string, rec: CookieRecord): boolean => {
			if (rec.hostOnly) return host === rec.domain;
			const d = rec.domain;
			return (
				host === d ||
				(host.length > d.length &&
					host.charCodeAt(host.length - d.length - 1) === 46 &&
					host.endsWith(d))
			);
		};
		const pathMatches = (reqPath: string, cookiePath: string): boolean => {
			if (reqPath === cookiePath) return true;
			const prefix = cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`;
			return reqPath.startsWith(prefix);
		};
		if (command.op === 'clear') {
			if (!command.origin) {
				this.#directCookies.clear();
				this.#directCookieCreated.clear();
				await this.#persistDirectCookieOps([{ op: 'clear' }]);
				return undefined;
			}
			const host = fastLowerHost(command.origin);
			if (host === null) return undefined;
			const deleteOps: Array<{ op: 'delete'; id: string }> = [];
			for (const [key, rec] of this.#directCookies.entries()) {
				if (hostMatches(host, rec)) {
					this.#directCookies.delete(key);
					this.#directCookieCreated.delete(key);
					deleteOps.push({
						op: 'delete',
						id: this.#directCookieId(rec.domain, rec.path, rec.name),
					});
				}
			}
			await this.#persistDirectCookieOps(deleteOps);
			return undefined;
		}
		if (command.op === 'set') {
			if (!command.url || command.url.indexOf(':') === -1) return undefined;
			let parsed: URL;
			try {
				parsed = new URL(command.url);
			} catch {
				return undefined;
			}
			const host = parsed.hostname;
			const p = parsed.pathname || '/';
			const slash = p.lastIndexOf('/');
			const defaultPath = slash > 0 ? p.slice(0, slash) : '/';
			const list = Array.isArray(command.setCookie)
				? command.setCookie
				: [command.setCookie];
			const ops: Array<
				| { op: 'put'; value: Record<string, unknown> }
				| { op: 'delete'; id: string }
			> = [];
			for (const raw of list) {
				if (typeof raw !== 'string') continue;
				const rawLen = raw.length;
				let firstEnd = raw.indexOf(';');
				if (firstEnd === -1) firstEnd = rawLen;
				let lo = 0;
				let hi = firstEnd;
				while (lo < hi && raw.charCodeAt(lo) <= 32) lo++;
				while (hi > lo && raw.charCodeAt(hi - 1) <= 32) hi--;
				if (lo === hi) continue;
				const eq = raw.indexOf('=', lo);
				if (eq === -1 || eq <= lo || eq >= hi) continue;
				let nameHi = eq;
				while (nameHi > lo && raw.charCodeAt(nameHi - 1) <= 32) nameHi--;
				let valLo = eq + 1;
				while (valLo < hi && raw.charCodeAt(valLo) <= 32) valLo++;
				const name = raw.slice(lo, nameHi);
				const value = raw.slice(valLo, hi);
				let domain = host;
				let hostOnly = true;
				let path = defaultPath;
				let expires: string | null = null;
				let expiresMs: number | undefined;
				let secure = false;
				let httpOnly = false;
				let sameSite: 'lax' | 'strict' | 'none' = 'lax';
				let expired = false;
				let pos = firstEnd + 1;
				while (pos < rawLen) {
					let segEnd = raw.indexOf(';', pos);
					if (segEnd === -1) segEnd = rawLen;
					let aLo = pos;
					let aHi = segEnd;
					while (aLo < aHi && raw.charCodeAt(aLo) <= 32) aLo++;
					while (aHi > aLo && raw.charCodeAt(aHi - 1) <= 32) aHi--;
					pos = segEnd + 1;
					if (aLo >= aHi) continue;
					const aEq = raw.indexOf('=', aLo);
					const aKeyLo = aLo;
					let aKeyHi: number;
					let aVal: string;
					if (aEq === -1 || aEq >= aHi) {
						aKeyHi = aHi;
						aVal = '';
					} else {
						aKeyHi = aEq;
						while (aKeyHi > aKeyLo && raw.charCodeAt(aKeyHi - 1) <= 32)
							aKeyHi--;
						let aValLo = aEq + 1;
						while (aValLo < aHi && raw.charCodeAt(aValLo) <= 32) aValLo++;
						aVal = raw.slice(aValLo, aHi);
					}
					const kLen = aKeyHi - aKeyLo;
					if (
						kLen === 6 &&
						(raw.charCodeAt(aKeyLo) | 32) === 100 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 111 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 109 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 97 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 105 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 110
					) {
						if (aVal) {
							const d = (
								aVal.charCodeAt(0) === 46 ? aVal.slice(1) : aVal
							).toLowerCase();
							if (
								host === d ||
								(host.length > d.length &&
									host.charCodeAt(host.length - d.length - 1) === 46 &&
									host.endsWith(d))
							) {
								domain = d;
								hostOnly = false;
							}
						}
					} else if (
						kLen === 4 &&
						(raw.charCodeAt(aKeyLo) | 32) === 112 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 97 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 116 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 104
					) {
						if (aVal.startsWith('/')) path = aVal;
					} else if (
						kLen === 7 &&
						(raw.charCodeAt(aKeyLo) | 32) === 109 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 97 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 120 &&
						raw.charCodeAt(aKeyLo + 3) === 45 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 97 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 103 &&
						(raw.charCodeAt(aKeyLo + 6) | 32) === 101
					) {
						if (aVal) {
							const secs = Number(aVal);
							if (Number.isFinite(secs)) {
								if (secs <= 0) expired = true;
								else {
									const rawExpires = now + secs * 1000;
									expiresMs = Number.isFinite(rawExpires)
										? Math.min(rawExpires, 8.64e15)
										: 8.64e15;
									expires = cachedIsoString(expiresMs);
								}
							}
						}
					} else if (
						kLen === 7 &&
						(raw.charCodeAt(aKeyLo) | 32) === 101 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 120 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 112 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 105 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 114 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 101 &&
						(raw.charCodeAt(aKeyLo + 6) | 32) === 115
					) {
						if (aVal && !expired && !expires) {
							const ms = parseCookieDateCached(aVal);
							if (Number.isFinite(ms)) {
								if (ms <= now) expired = true;
								else {
									expiresMs = Math.min(ms, 8.64e15);
									expires = cachedIsoString(expiresMs);
								}
							}
						}
					} else if (
						kLen === 6 &&
						(raw.charCodeAt(aKeyLo) | 32) === 115 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 101 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 99 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 117 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 114 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 101
					) {
						secure = true;
					} else if (
						kLen === 8 &&
						(raw.charCodeAt(aKeyLo) | 32) === 104 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 116 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 116 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 112 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 111 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 110 &&
						(raw.charCodeAt(aKeyLo + 6) | 32) === 108 &&
						(raw.charCodeAt(aKeyLo + 7) | 32) === 121
					) {
						httpOnly = true;
					} else if (
						kLen === 8 &&
						(raw.charCodeAt(aKeyLo) | 32) === 115 &&
						(raw.charCodeAt(aKeyLo + 1) | 32) === 97 &&
						(raw.charCodeAt(aKeyLo + 2) | 32) === 109 &&
						(raw.charCodeAt(aKeyLo + 3) | 32) === 101 &&
						(raw.charCodeAt(aKeyLo + 4) | 32) === 115 &&
						(raw.charCodeAt(aKeyLo + 5) | 32) === 105 &&
						(raw.charCodeAt(aKeyLo + 6) | 32) === 116 &&
						(raw.charCodeAt(aKeyLo + 7) | 32) === 101
					) {
						const len = aVal.length;
						if (
							len === 3 &&
							(aVal.charCodeAt(0) | 32) === 108 &&
							(aVal.charCodeAt(1) | 32) === 97 &&
							(aVal.charCodeAt(2) | 32) === 120
						)
							sameSite = 'lax';
						else if (
							len === 4 &&
							(aVal.charCodeAt(0) | 32) === 110 &&
							(aVal.charCodeAt(1) | 32) === 111 &&
							(aVal.charCodeAt(2) | 32) === 110 &&
							(aVal.charCodeAt(3) | 32) === 101
						)
							sameSite = 'none';
						else if (
							len === 6 &&
							(aVal.charCodeAt(0) | 32) === 115 &&
							(aVal.charCodeAt(1) | 32) === 116 &&
							(aVal.charCodeAt(2) | 32) === 114 &&
							(aVal.charCodeAt(3) | 32) === 105 &&
							(aVal.charCodeAt(4) | 32) === 99 &&
							(aVal.charCodeAt(5) | 32) === 116
						)
							sameSite = 'strict';
					}
				}
				const key = `${domain}\0${path}\0${name}`;
				const id = this.#directCookieId(domain, path, name);
				const existing = this.#directCookies.get(key);
				const source = (command as { source?: 'http' | 'script' }).source;
				if (existing?.httpOnly && source === 'script') continue;
				if (name.length + value.length > 4096) continue;
				if (expired) {
					this.#directCookies.delete(key);
					this.#directCookieCreated.delete(key);
					ops.push({ op: 'delete', id });
				} else {
					const created = this.#directCookieCreated.get(key) ?? now;
					if (existing) this.#directCookies.delete(key);
					this.#directCookies.set(key, {
						name,
						value,
						domain,
						path,
						expires,
						secure,
						httpOnly,
						sameSite,
						hostOnly,
					});
					this.#directCookieCreated.set(key, created);
					const cookieVal: {
						id: string;
						name: string;
						value: string;
						domain: string;
						hostOnly: boolean;
						path: string;
						secure: boolean;
						httpOnly: boolean;
						sameSite: typeof sameSite;
						created: number;
						expires?: number;
					} = {
						id,
						name,
						value,
						domain,
						hostOnly,
						path,
						secure,
						httpOnly,
						sameSite,
						created,
					};
					if (expiresMs !== undefined) cookieVal.expires = expiresMs;
					ops.push({
						op: 'put',
						value: cookieVal,
					});
					// Enforce Chrome's 180-cookie per-domain cap (evicting expired,
					// then non-Secure and oldest inserted).
					const domainKeys: Array<[string, CookieRecord]> = [];
					for (const [k, rec] of this.#directCookies.entries()) {
						if (rec.domain === domain) {
							if (rec.expires !== null) {
								const expMs = parseCookieDateCached(rec.expires);
								if (Number.isFinite(expMs) && expMs <= now) {
									this.#directCookies.delete(k);
									this.#directCookieCreated.delete(k);
									ops.push({
										op: 'delete',
										id: this.#directCookieId(rec.domain, rec.path, rec.name),
									});
									continue;
								}
							}
							domainKeys.push([k, rec]);
						}
					}
					if (domainKeys.length > 180) {
						const excess = domainKeys.length - 180;
						if (excess === 1) {
							let victim: [string, CookieRecord] | null = null;
							for (let i = 0; i < domainKeys.length; i++) {
								const pair = domainKeys[i];
								if (pair[0] === key) continue;
								if (
									victim === null ||
									Number(pair[1].secure) < Number(victim[1].secure)
								) {
									victim = pair;
								}
							}
							if (victim !== null) {
								const [evKey, evRec] = victim;
								this.#directCookies.delete(evKey);
								this.#directCookieCreated.delete(evKey);
								ops.push({
									op: 'delete',
									id: this.#directCookieId(
										evRec.domain,
										evRec.path,
										evRec.name,
									),
								});
							}
						} else {
							let removed = 0;
							for (let i = 0; i < domainKeys.length && removed < excess; i++) {
								const entry = domainKeys[i];
								const evKey = entry[0];
								const evRec = entry[1];
								if (evKey === key || evRec.secure) continue;
								this.#directCookies.delete(evKey);
								this.#directCookieCreated.delete(evKey);
								ops.push({
									op: 'delete',
									id: this.#directCookieId(
										evRec.domain,
										evRec.path,
										evRec.name,
									),
								});
								removed++;
							}
							for (let i = 0; i < domainKeys.length && removed < excess; i++) {
								const entry = domainKeys[i];
								const evKey = entry[0];
								const evRec = entry[1];
								if (evKey === key || !evRec.secure) continue;
								this.#directCookies.delete(evKey);
								this.#directCookieCreated.delete(evKey);
								ops.push({
									op: 'delete',
									id: this.#directCookieId(
										evRec.domain,
										evRec.path,
										evRec.name,
									),
								});
								removed++;
							}
						}
					}
				}
			}
			await this.#persistDirectCookieOps(ops);
			return undefined;
		}
		if (command.op === 'get') {
			if (!command.url || command.url.indexOf(':') === -1) return '';
			let parsed: URL;
			try {
				parsed = new URL(command.url);
			} catch {
				return '';
			}
			const host = parsed.hostname;
			const reqPath = parsed.pathname || '/';
			const isSecure = parsed.protocol === 'https:';
			const matched: CookieRecord[] = [];
			const expiredOps: Array<{ op: 'delete'; id: string }> = [];
			for (const [key, rec] of this.#directCookies.entries()) {
				if (rec.expires !== null) {
					const expMs = parseCookieDateCached(rec.expires);
					if (Number.isFinite(expMs) && expMs <= now) {
						this.#directCookies.delete(key);
						this.#directCookieCreated.delete(key);
						expiredOps.push({
							op: 'delete',
							id: this.#directCookieId(rec.domain, rec.path, rec.name),
						});
						continue;
					}
				}
				if (
					(command as { includeHttpOnly?: boolean }).includeHttpOnly ===
						false &&
					rec.httpOnly
				)
					continue;
				if (rec.secure && !isSecure) continue;
				if (!hostMatches(host, rec)) continue;
				if (!pathMatches(reqPath, rec.path)) continue;
				matched.push(rec);
			}
			if (expiredOps.length > 0) {
				void this.#persistDirectCookieOps(expiredOps);
			}
			// Keep most-specific path and domain cookies first within 32 KiB.
			if (matched.length > 1) {
				let sorted = true;
				for (let i = 1; i < matched.length; i++) {
					const prev = matched[i - 1];
					const curr = matched[i];
					if (
						curr.path.length > prev.path.length ||
						(curr.path.length === prev.path.length &&
							curr.domain.length > prev.domain.length)
					) {
						sorted = false;
						break;
					}
				}
				if (!sorted) {
					matched.sort(
						(a, b) =>
							b.path.length - a.path.length ||
							b.domain.length - a.domain.length,
					);
				}
			}
			let byteLen = 0;
			let out = '';
			for (const rec of matched) {
				const crumb = `${rec.name}=${rec.value}`;
				const addLen = out.length > 0 ? crumb.length + 2 : crumb.length;
				if (byteLen + addLen > 32 * 1024) break;
				out = out.length > 0 ? `${out}; ${crumb}` : crumb;
				byteLen += addLen;
			}
			return out;
		}
		if (command.op === 'list') {
			let filterHost = '';
			if (command.origin) {
				const parsed = fastLowerHost(command.origin);
				if (parsed === null) return [];
				filterHost = parsed;
			}
			const out: CookieRecord[] = [];
			const expiredOps: Array<{ op: 'delete'; id: string }> = [];
			for (const [key, rec] of this.#directCookies.entries()) {
				if (rec.expires !== null) {
					const expMs = parseCookieDateCached(rec.expires);
					if (Number.isFinite(expMs) && expMs <= now) {
						this.#directCookies.delete(key);
						this.#directCookieCreated.delete(key);
						expiredOps.push({
							op: 'delete',
							id: this.#directCookieId(rec.domain, rec.path, rec.name),
						});
						continue;
					}
				}
				if (filterHost && !hostMatches(filterHost, rec)) continue;
				out.push(rec);
			}
			if (expiredOps.length > 0) {
				void this.#persistDirectCookieOps(expiredOps);
			}
			return out;
		}
		return undefined;
	}
	/** @internal which of these service worker clients no longer exist (ClientFrames; the controller frame asks for its host) */
	async goneClients(clients: string[]): Promise<string[]> {
		await this.#ready;
		const gone = await this.#call('goneClients', clients);
		// the site pool: a slot's documents are its worker's clients
		return this.#sites && gone.length ? this.#sites.goneClients(gone) : gone;
	}
	/**
	 * The cookie jar, for the host application only (pages never reach this
	 * port): read what the proxy would send, import Set-Cookie headers,
	 * export records, or wipe an origin.
	 */
	readonly cookies: CookieJar = cookieJar(async (command) => {
		const result = await this.cookieCommand(command);
		// every site's cookies are gone: so are the ids this origin's
		// controllers keep, the one name that would have outlived them
		if (command.op === 'clear' && command.origin === undefined)
			await forgetControllerIds();
		return result;
	});
	/**
	 * The passkeys the service worker holds for proxied sites
	 * (docs/passkeys.md), for the host application only: list them, forget
	 * one, or forget every one (of a relying party). `forgetStorage(origin)`
	 * forgets a site's too; `cookies.clear()` leaves them.
	 */
	readonly passkeys: PasskeyManager = passkeyManager((command) =>
		this.passkeyCommand(command),
	);
	/**
	 * Clear a site's virtualized storage (localStorage, sessionStorage,
	 * IndexedDB, Cache Storage) on the proxy origin, and the passkeys its host
	 * could have made (docs/passkeys.md): the "Forget me when I close this
	 * site" shield, called by the host once the site's last tab closes. The
	 * cookie jar is wiped through `cookies.clear(origin)`.
	 */
	async forgetStorage(origin: string): Promise<void> {
		this.#forgetShadowLocalStorage(origin);
		// the site pool: the site's storage is its slot's
		this.#sites?.apply('forgetStorage', origin);
		if (this.directOnly) return;
		await this.#ready;
		await this.#call('forgetStorage', origin);
	}
	/**
	 * A search engine's completions for `text`, as the host's own address
	 * bar shows them (src/controller/suggest.ts): asked through the
	 * transport from the engine's OpenSearch suggest endpoint, as a request
	 * of the host's (no proxied page's cookies or partition, no cookies at
	 * all), with the fields Chrome's omnibox sends. `options.engine` names
	 * the engine (an id of SEARCH_ENGINES or a SearchBuilder template of
	 * one, Google by default), `options.endpoint` any other engine's. Needs
	 * no service worker: it waits only for the transport.
	 */
	async suggest(
		text: string,
		options: SuggestOptions | null = {},
	): Promise<string[]> {
		await this.#transportUp;
		return suggestThrough(
			this.transport,
			text,
			options ?? {},
			this.config.userAgent,
		);
	}
	/** the proxied URL a frame should navigate to in order to load `url` */
	async route(url: string): Promise<string> {
		if (this.directOnly) {
			throw new Error(
				'StompController: "route" requires a service worker (disabled in direct-only mode)',
			);
		}
		if (this.#closed) {
			throw new Error('Controller closed');
		}
		await this.#ready;
		return new URL(await this.#call('route', url), this.directory).href;
	}
	/**
	 * @internal the isolated host navigates a frame to the route `routed`
	 * itself (frame.ts frameCommand `typed`): its navigation waits for no
	 * document's hint. (A worker of a build that has no such call refuses.)
	 */
	async typed(routed: string): Promise<void> {
		await this.#ready;
		await this.#call('typed', routed);
	}
	/**
	 * @internal a frame was stopped (Frame.stop) while its navigation to the
	 * route `routed` may still wait for its answer: the worker answers it
	 * with a 204, which commits nothing; `early`, also when its request
	 * comes only after this (the frame's own stop does not end a
	 * navigation the host sent a frame of another origin). (A worker of a
	 * build that has no such call refuses.)
	 */
	async stopNavigation(routed: string, early = false): Promise<void> {
		// (a route of a slot of the site pool is its worker's, which its
		// agent reaches: a dialed frame's call made from a slot)
		const origin = routedOrigin(routed);
		if (origin !== location.origin && this.#sites?.has(origin))
			return this.#sites.navigation(origin, { op: 'stop', routed, early });
		await this.#call('stopNavigation', early ? { routed, early } : { routed });
	}
	/** @internal a frame is sent to the route `routed` again: the worker drops it no longer (stopNavigation `early`) */
	async navigationSent(routed: string): Promise<void> {
		const origin = routedOrigin(routed);
		if (origin !== location.origin && this.#sites?.has(origin))
			return this.#sites.navigation(origin, { op: 'sent', routed });
		await this.#call('navigationSent', routed);
	}
	/**
	 * @internal just call stomp (./justCallStomp.ts): a token for one call
	 * of the routed URL `routed`, which the worker of `routed`'s origin now
	 * holds for it (src/server/called.ts allowCallToken): this controller's
	 * own, or under the site pool a slot's, told through the slot's agent
	 * (which runs with this controller's `dialing`). The worker refuses one
	 * for a controller that did not opt in (`init.dialing`); a slot whose
	 * agent does not answer gives none (the call throws).
	 */
	async callToken(routed: string): Promise<string> {
		const token = bytesToHex(
			crypto.getRandomValues(new Uint8Array(CALL_TOKEN_DIGITS / 2)),
		);
		const origin = routedOrigin(routed);
		if (origin !== location.origin && this.#sites?.has(origin)) {
			if (this.config.dialing !== true)
				throw new Error('Stomp: no call of this route');
			await this.#sites.callToken(origin, token, routed);
			return token;
		}
		await this.#ready;
		await this.#call('callToken', { token, routed });
		return token;
	}
	/** @internal a slot's agent: have this controller's worker hold `token` for one call of `routed` (callToken, asked by the hub) */
	async siteCallToken(token: string, routed: string): Promise<void> {
		await this.#ready;
		await this.#call('callToken', { token, routed });
	}
	/**
	 * The real URL a routed one stands for (the inverse of `route()`, with
	 * this controller's codec), or null for anything that is not a route: a
	 * host reading a routed URL off a frame or a report never has to parse
	 * one itself.
	 */
	async unroute(url: string): Promise<string | null> {
		await this.#ready;
		const routed = new URL(url, this.directory);
		// a slot of the site pool has the same routes on its own origin
		return this.#call(
			'unroute',
			this.#sites?.has(routed.origin)
				? new URL(
						`${routed.pathname}${routed.search}${routed.hash}`,
						this.directory,
					).href
				: routed.href,
		);
	}
	/**
	 * @internal the site pool: the slot `url`'s site is shown from (its
	 * origin), once that slot's agent and worker are up; null without a pool
	 */
	async siteOrigin(url: string): Promise<string | null> {
		if (!this.#sites) return null;
		await this.#ready;
		let site: string;
		try {
			site = await this.#call('siteOf', url);
		} catch (error) {
			// no site of its own (about:blank, a data: URL): any slot will do
			site = 'null';
		}
		// null: its slot does not answer from here (a network that lets
		// through the host's port alone, a slot left out since): the site is
		// shown from this page's origin, as without a pool
		return this.#sites.originOf(site);
	}
	/**
	 * @internal the site pool: the size of a host frame about to navigate to
	 * the slot `origin` (reportViewport), told to that slot's worker before
	 * the frame goes there: its top-level navigation's viewport hints
	 */
	async siteViewport(
		origin: string,
		width: number,
		height: number,
		colorScheme?: 'light' | 'dark',
	) {
		if (this.#sites && width > 0 && height > 0)
			await this.#sites.applyTo(origin, 'viewport', [
				Math.round(width),
				Math.round(height),
				colorScheme,
			]);
	}
	/** @internal the site pool: its slots' origins (none without a pool) */
	get siteOrigins(): string[] {
		return this.#sites?.origins ?? [];
	}
	/** whether this controller shows the sites from a pool of origins (ControllerInit.sitePool) */
	get siteMode(): boolean {
		return !!this.#sites;
	}
	/** @internal the site pool: whether the slot `origin` is left out while this page lives (it did not answer, or its agent is gone) */
	siteOriginLeftOut(origin: string): boolean {
		return !!this.#sites?.leftOut(origin);
	}
	/** @internal the site pool: whether `origin` is one of its slots */
	siteOriginKnown(origin: string): boolean {
		return !!this.#sites?.has(origin);
	}
	/** @internal the site pool: the slot `origin` sent a navigation back here (its agent is gone) */
	siteLeftOut(origin: string) {
		this.#sites?.leaveOut(origin);
	}
	/**
	 * @internal the site pool: ask the agent of `origin` about run `run` of
	 * the frame at `index` of this page (a run of this page's own origin, a
	 * site shown without the pool, is this realm's to answer)
	 */
	siteHistory(
		origin: string,
		index: number,
		run: number,
		op: SiteHistoryOp,
	): Promise<SiteHistoryAnswer | null> {
		if (origin === location.origin) {
			const win = window[index] as Window | undefined;
			return win
				? answerRun(win, run, op, helperNames(this.config).client)
				: Promise.resolve(null);
		}
		return this.#sites
			? this.#sites.history(origin, index, run, op)
			: Promise.resolve(null);
	}
	/** @internal the site pool: tell every slot's agent `op` of the frame at `index` of this page, unanswered */
	siteTell(index: number, op: SiteHistoryOp) {
		this.#sites?.tell(index, op);
	}
	/** @internal the site pool: what the frame at `index` of the host's page shows, asked of the agent of `origin` */
	siteFrameInfo(origin: string, index: number): Promise<SiteFrameInfo | null> {
		return this.#sites
			? this.#sites.frameInfo(origin, index)
			: Promise.resolve(null);
	}
	/** @internal the site pool: a user activation in the frame at `index`, told to the agent of `origin` */
	siteActivated(
		origin: string,
		index: number,
		token: string,
		nested: boolean,
	): Promise<boolean> {
		return this.#sites
			? this.#sites.activated(origin, index, token, nested)
			: Promise.resolve(false);
	}
	/** @internal the site pool: a command of the isolated RemoteController for the frame at `index` of the host's page, to the agent of `origin` (frame.ts frameCommand) */
	siteCommand(
		origin: string,
		index: number,
		command: SiteHistoryCommand,
	): Promise<boolean | null> {
		return this.#sites
			? this.#sites.command(origin, index, command)
			: Promise.resolve(null);
	}
	/** @internal a frame's report, or its history's state, changed: tell the host */
	frameNavigated(info: NavigateInfo, frame: Frame) {
		this.#init.onNavigate?.(info, frame);
		this.dispatchEvent(
			new CustomEvent('navigate', { detail: { info, frame } }),
		);
	}
	/** the site pool: the host changed the jar; every slot's worker tells its documents */
	#jarChanged() {
		if (this.#worker && 'jarChanged' in this.#worker)
			this.#worker.jarChanged('');
		else jarChanged('');
	}
	/** @internal a slot's agent: a navigation from another slot's worker is on its way */
	async siteArrive(arrival: SiteArrival): Promise<void> {
		await this.#call('arrive', arrival);
	}
	/** @internal a slot's agent: what the hub's host changed for every worker (FannedMethod) */
	async siteApply(method: FannedMethod, args: unknown): Promise<void> {
		switch (method) {
			case 'rules':
				return this.setRules(args as RequestRule[]);
			case 'shields':
				this.#shields.replace(args as SiteShields[]);
				return;
			case 'adblock': {
				const change = args as { init: AdblockInit | null; refresh?: boolean };
				this.#adblock = change.init;
				if (change.init) this.config.adblock = true;
				else delete this.config.adblock;
				await this.#ready;
				await this.#call('adblock', change);
				return;
			}
			case 'clearCache':
				return this.clearCache();
			case 'forgetStorage':
				return this.forgetStorage(String(args));
			case 'forgetDeviceIds':
				await this.#ready;
				return this.#call(
					'forgetDeviceIds',
					typeof args === 'string' ? args : undefined,
				);
			case 'viewport': {
				const [width, height, colorScheme] = args as [number, number, unknown];
				this.reportViewport(
					Number(width),
					Number(height),
					schemeOf(colorScheme),
				);
				return;
			}
		}
	}
	/** @internal a slot's agent: the hub's clock */
	siteTick() {
		this.#keepAlive();
	}
	/** the options a slot's agent runs its controller with: this one's, as resolved */
	#agentOptions(): Partial<ControllerInit> {
		const init = this.#init;
		const config = this.config;
		const hooks = config.hooks;
		const payload: Record<string, unknown> = {
			id: this.id,
			codec: config.codec,
			adblock: this.#adblock ? (init.adblock ?? true) : false,
			rules: this.#rules,
			shields: this.#shields.all(),
			rewriteTimeout: this.#rewriteTimeout,
			// how the host was loaded, while the page it shows again may still
			// be coming (the worker's RESTORE_WINDOW_MS); none after, nor a
			// guess of the agent's own (its frame is no reloaded document)
			hostReload:
				this.#hostReloaded &&
				Date.now() - this.#hostReloaded.at < HOST_RESTORE_MS
					? this.#hostReloaded.mode
					: null,
		};
		if (config.userAgent !== undefined) payload.userAgent = config.userAgent;
		if (config.cache === false) payload.cache = false;
		if (config.allowInvalidJs === false) payload.allowInvalidJs = false;
		if (config.membrane === false) payload.membrane = false;
		if (config.serviceWorkers === false) payload.serviceWorkers = false;
		if (config.rewriter) payload.rewriter = config.rewriter;
		if (config.serviceWorkerTimeout)
			payload.serviceWorkerTimeout = config.serviceWorkerTimeout;
		if (config.serviceWorkerEventDelay)
			payload.serviceWorkerEventDelay = config.serviceWorkerEventDelay;
		if (config.fetchTimeout) payload.fetchTimeout = config.fetchTimeout;
		if (config.navigationHintWait)
			payload.navigationHintWait = config.navigationHintWait;
		if (config.assets) payload.assets = config.assets;
		// a slot's documents are framed where this controller's are
		if (config.frameAncestors?.length)
			payload.frameAncestors = config.frameAncestors;
		if (config.openTab) payload.openTab = true;
		// just call stomp: the slot's worker serves the call page and
		// answers the calls of the hub's dialed frames (content slots)
		if (config.dialing === true) payload.dialing = true;
		if (config.requestLog) payload.requestLog = true;
		if (config.errorPage) payload.errorPage = config.errorPage;
		if (config.names) payload.names = config.names;
		if (hooks) {
			const hInit: { pre?: { source: string }; post?: { source: string } } = {};
			if (hooks.pre) hInit.pre = { source: hooks.pre };
			if (hooks.post) hInit.post = { source: hooks.post };
			const hObj: { init: typeof hInit; workers?: true } = { init: hInit };
			if (hooks.workers) hObj.workers = true;
			payload.hooks = hObj;
		}
		return payload as unknown as Partial<ControllerInit>;
	}
	/** @internal watch a frame element's geometry (one a frame adopted) */
	watchGeometry(element: HTMLIFrameElement) {
		this.#geometry.observe(element);
	}
	createFrame(element: HTMLIFrameElement = document.createElement('iframe')) {
		const frame = new Frame(this, element, this.#sandbox);
		this.frames.push(frame);
		this.#geometry.observe(element);
		return frame;
	}
	#warmCodec(): Promise<void> {
		if (this.#codec) return Promise.resolve();
		return (this.#codecPromise ??= this.#call('codecKey', undefined)
			.then((key) => {
				if (typeof key === 'string') {
					this.#codec = parseConfig(this.config, key).codec;
				}
			})
			.catch(() => {
				this.#codecPromise = null;
			}));
	}
	#decodeInlineDataUrl(urlHref: string): WorkerBinaryFetchResult | null {
		const commaIdx = urlHref.indexOf(',');
		if (commaIdx < 5) return null;
		const meta = urlHref.slice(5, commaIdx);
		const payload = urlHref.slice(commaIdx + 1);
		let isBase64 = false;
		let contentType = '';
		const metaLen = meta.length;
		let start = 0;
		while (start <= metaLen) {
			const semi = meta.indexOf(';', start);
			const end = semi === -1 ? metaLen : semi;
			let s = start;
			let e = end;
			while (s < e) {
				const c = meta.charCodeAt(s);
				if (
					c === 32 ||
					(c >= 9 && c <= 13) ||
					c === 160 ||
					c === 0xfeff ||
					(c >= 0x2000 && c <= 0x200a) ||
					c === 0x1680 ||
					c === 0x2028 ||
					c === 0x2029 ||
					c === 0x202f ||
					c === 0x205f ||
					c === 0x3000
				)
					s++;
				else break;
			}
			while (e > s) {
				const c = meta.charCodeAt(e - 1);
				if (
					c === 32 ||
					(c >= 9 && c <= 13) ||
					c === 160 ||
					c === 0xfeff ||
					(c >= 0x2000 && c <= 0x200a) ||
					c === 0x1680 ||
					c === 0x2028 ||
					c === 0x2029 ||
					c === 0x202f ||
					c === 0x205f ||
					c === 0x3000
				)
					e--;
				else break;
			}
			if (s < e) {
				if (
					e - s === 6 &&
					(meta.charCodeAt(s) | 32) === 98 &&
					(meta.charCodeAt(s + 1) | 32) === 97 &&
					(meta.charCodeAt(s + 2) | 32) === 115 &&
					(meta.charCodeAt(s + 3) | 32) === 101 &&
					meta.charCodeAt(s + 4) === 54 &&
					meta.charCodeAt(s + 5) === 52
				) {
					isBase64 = true;
				} else {
					const part = meta.slice(start, end);
					contentType = contentType ? `${contentType};${part}` : part;
				}
			}
			if (semi === -1) break;
			start = semi + 1;
		}
		if (!contentType) contentType = 'text/plain;charset=US-ASCII';
		let body: Uint8Array;
		if (isBase64) {
			try {
				body = decodeBase64(payload);
			} catch {
				return null;
			}
		} else {
			let decoded = payload;
			if (payload.includes('%')) {
				try {
					decoded = decodeURIComponent(payload);
				} catch {
					// Keep raw payload if percent-encoding is partial.
				}
			}
			body = UTF8_ENCODER.encode(decoded);
		}
		return {
			status: 200,
			statusText: 'OK',
			url: urlHref,
			headers: { 'content-type': contentType },
			body,
		};
	}

	/** Pulls unified hosts entries from the configured holyWisp control client. */
	async syncLocalHosts(): Promise<number> {
		if (!this.holyWispControl) return 0;
		return await this.localHosts.syncFromControlClient(this.holyWispControl);
	}

	/** Returns native OS pthread pool stats inside `stomp-webview`, or `null` otherwise. */
	async nativeStats(): Promise<NativePoolStats | null> {
		return await getNativeStats();
	}

	#openShadowDiskCache(): Promise<Cache | null> {
		if (this.#shadowDiskCachePromise) return this.#shadowDiskCachePromise;
		if (typeof caches === 'undefined' || typeof caches.open !== 'function') {
			this.#shadowManifestReady = Promise.resolve();
			this.#shadowDiskCachePromise = Promise.resolve(null);
			return this.#shadowDiskCachePromise;
		}
		let resolveManifest!: () => void;
		this.#shadowManifestReady = new Promise<void>((resolve) => {
			resolveManifest = resolve;
		});
		this.#shadowDiskCachePromise = caches
			.open('stomp-shadow-http-v1')
			.then((cache) => {
				if (cache) {
					cache
						.keys()
						.then((reqs) => {
							for (const req of reqs) {
								if (req.url) this.#shadowCacheManifest.add(req.url);
							}
						})
						.catch(() => {
							// ignore hydration errors
						})
						.finally(() => {
							resolveManifest();
						});
				} else {
					resolveManifest();
				}
				return cache;
			})
			.catch(() => {
				resolveManifest();
				return null;
			});
		return this.#shadowDiskCachePromise;
	}
	#storeShadowMemCache(
		key: string,
		result: WorkerBinaryFetchResult,
		ttlMs: number,
	): void {
		const prev = this.#shadowMemCache.get(key);
		if (prev) {
			this.#shadowMemCacheBytes = Math.max(
				0,
				this.#shadowMemCacheBytes - prev.bytes,
			);
			this.#shadowMemCache.delete(key);
		}
		this.#shadowCacheManifest.add(key);
		const entryBytes = result.body.byteLength;
		const maxEntries = 256;
		const maxBytes = 48 * 1024 * 1024;
		if (
			this.#shadowMemCache.size >= maxEntries ||
			(this.#shadowMemCache.size > 0 &&
				this.#shadowMemCacheBytes + entryBytes > maxBytes)
		) {
			const targetSize =
				this.#shadowMemCache.size >= maxEntries
					? maxEntries - Math.max(1, maxEntries >> 3)
					: maxEntries - 1;
			for (const [oldestKey, oldest] of this.#shadowMemCache) {
				this.#shadowMemCache.delete(oldestKey);
				this.#shadowMemCacheBytes = Math.max(
					0,
					this.#shadowMemCacheBytes - oldest.bytes,
				);
				if (
					this.#shadowMemCache.size <= targetSize &&
					this.#shadowMemCacheBytes + entryBytes <= maxBytes
				) {
					break;
				}
			}
		}
		this.#shadowMemCache.set(key, {
			res: { ...result, body: result.body.slice() },
			expiresAt: Date.now() + ttlMs,
			bytes: entryBytes,
		});
		this.#shadowMemCacheBytes += entryBytes;
	}
	async #shadowFetchRaw(
		targetUrl: string,
		reqInit?: {
			method?: string;
			body?: string | Uint8Array;
			headers?: Record<string, string>;
			contentType?: string;
			acceptDefault?: string;
			referer?: string;
			fetchDest?: string;
			fetchMode?: string;
			fetchUser?: boolean;
			transport?: ProxyTransport;
			useNativeBridge?: boolean;
			signal?: AbortSignal;
			stream?: boolean;
			internalBypassCache?: boolean;
			onRedirect?: (nextUrl: string) => void;
			onRequest?: (info: RequestEvent) => void;
		},
	): Promise<WorkerBinaryFetchResult> {
		const startedAt =
			typeof performance !== 'undefined' ? performance.now() : Date.now();
		const emitRequestLog = (
			status: number,
			bytes: number | null,
			finalUrl: string,
			extra?: { error?: string; kind?: RequestInfo['kind']; cached?: boolean },
		): void => {
			const now =
				typeof performance !== 'undefined' ? performance.now() : Date.now();
			const rawDest = reqInit?.fetchDest ?? 'empty';
			const destination = rawDest === 'empty' ? 'fetch' : rawDest;
			const event: RequestEvent = {
				url: finalUrl,
				method: fastUpperMethod(reqInit?.method ?? 'GET'),
				destination,
				status,
				ms: Math.max(0, Math.round(now - startedAt)),
				cached: extra?.cached === true,
				bytes,
				frame: null,
			};
			if (extra?.error) event.error = extra.error;
			if (extra?.kind) event.kind = extra.kind;
			if (reqInit?.onRequest) {
				reqInit.onRequest(event);
			} else {
				this.#onRequest?.(event);
			}
		};
		const signal = reqInit?.signal;
		const makeAbortError = (): Error => {
			const err = new Error('The operation was aborted.');
			err.name = 'AbortError';
			return err;
		};
		const throwIfAborted = () => {
			if (signal?.aborted) throw makeAbortError();
		};
		throwIfAborted();
		let currentUrl: URL;
		try {
			currentUrl = new URL(targetUrl);
		} catch {
			throw new TypeError(`Invalid fetch URL: ${targetUrl}`);
		}
		if (currentUrl.protocol === 'data:') {
			const decoded = this.#decodeInlineDataUrl(currentUrl.href);
			if (decoded) return decoded;
			throw new TypeError(`Invalid data URL: ${targetUrl}`);
		}
		if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
			throw new TypeError(
				`Unsupported URL scheme for transport fetch: ${currentUrl.protocol}`,
			);
		}
		const methodUpper = fastUpperMethod(reqInit?.method ?? 'GET');
		const rawDest = reqInit?.fetchDest;
		let isCacheableStatic = false;
		if (
			methodUpper === 'GET' &&
			!reqInit?.body &&
			!reqInit?.stream &&
			rawDest
		) {
			switch (rawDest.length) {
				case 4:
					isCacheableStatic =
						rawDest === 'font' ||
						((rawDest.charCodeAt(0) | 32) === 102 &&
							(rawDest.charCodeAt(1) | 32) === 111 &&
							(rawDest.charCodeAt(2) | 32) === 110 &&
							(rawDest.charCodeAt(3) | 32) === 116);
					break;
				case 5:
					if (rawDest === 'style' || rawDest === 'image') {
						isCacheableStatic = true;
					} else {
						const c0 = rawDest.charCodeAt(0) | 32;
						if (c0 === 115) {
							isCacheableStatic =
								(rawDest.charCodeAt(1) | 32) === 116 &&
								(rawDest.charCodeAt(2) | 32) === 121 &&
								(rawDest.charCodeAt(3) | 32) === 108 &&
								(rawDest.charCodeAt(4) | 32) === 101;
						} else if (c0 === 105) {
							isCacheableStatic =
								(rawDest.charCodeAt(1) | 32) === 109 &&
								(rawDest.charCodeAt(2) | 32) === 97 &&
								(rawDest.charCodeAt(3) | 32) === 103 &&
								(rawDest.charCodeAt(4) | 32) === 101;
						}
					}
					break;
				case 6:
					isCacheableStatic =
						rawDest === 'script' ||
						((rawDest.charCodeAt(0) | 32) === 115 &&
							(rawDest.charCodeAt(1) | 32) === 99 &&
							(rawDest.charCodeAt(2) | 32) === 114 &&
							(rawDest.charCodeAt(3) | 32) === 105 &&
							(rawDest.charCodeAt(4) | 32) === 112 &&
							(rawDest.charCodeAt(5) | 32) === 116);
					break;
			}
		}
		if (isCacheableStatic && !reqInit?.internalBypassCache) {
			const cacheKey = currentUrl.href;
			const cached = this.#shadowMemCache.get(cacheKey);
			if (cached) {
				if (Date.now() < cached.expiresAt) {
					// Refresh LRU position.
					this.#shadowMemCache.delete(cacheKey);
					this.#shadowMemCache.set(cacheKey, cached);
					emitRequestLog(
						cached.res.status,
						cached.res.body.byteLength,
						cached.res.url,
						{ cached: true },
					);
					return {
						...cached.res,
						body: cached.res.body.slice(),
					};
				}
				this.#shadowMemCacheBytes = Math.max(
					0,
					this.#shadowMemCacheBytes - cached.bytes,
				);
				this.#shadowMemCache.delete(cacheKey);
			}
			const inflight = this.#shadowInflight.get(cacheKey);
			if (inflight) {
				const shared = await inflight;
				return { ...shared, body: shared.body.slice() };
			}
			const pending = (async (): Promise<WorkerBinaryFetchResult> => {
				const disk = await this.#openShadowDiskCache();
				if (disk) {
					try {
						const match = await disk.match(cacheKey);
						if (match) {
							const expiresAt = Number(match.headers.get('x-stomp-expires'));
							if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
								const body = new Uint8Array(await match.arrayBuffer());
								const headers: Record<string, string> = {};
								const ct = match.headers.get('content-type');
								if (ct) headers['content-type'] = ct;
								const hit: WorkerBinaryFetchResult = {
									status: 200,
									statusText: 'OK',
									url: cacheKey,
									headers,
									body,
								};
								this.#storeShadowMemCache(
									cacheKey,
									hit,
									Math.max(10_000, expiresAt - Date.now()),
								);
								emitRequestLog(200, body.byteLength, cacheKey, {
									cached: true,
								});
								return hit;
							}
							void disk.delete(cacheKey).catch(() => {});
						}
					} catch {
						// Ignore disk cache read errors.
					}
				}
				return this.#shadowFetchRaw(cacheKey, {
					...reqInit,
					internalBypassCache: true,
				});
			})().finally(() => {
				if (this.#shadowInflight.get(cacheKey) === pending) {
					this.#shadowInflight.delete(cacheKey);
				}
			});
			this.#shadowInflight.set(cacheKey, pending);
			const shared = await pending;
			return { ...shared, body: shared.body.slice() };
		}
		const activeTransport = reqInit?.transport ?? this.transport;
		let transportReady = false;
		const ensureTransportReady = async (): Promise<void> => {
			if (transportReady) return;
			if (activeTransport === this.transport) {
				await this.#transportUp;
			} else {
				await this.#transportUp;
				if (!activeTransport.ready) {
					await activeTransport.init().catch(() => {});
				}
			}
			transportReady = true;
		};
		let method = fastUpperMethod(reqInit?.method ?? 'GET');
		let body: BodyInit | null = null;
		if (reqInit?.body !== undefined && reqInit?.body !== null) {
			if (typeof reqInit.body === 'string') {
				body = reqInit.body;
			} else if (reqInit.body instanceof Uint8Array) {
				if (reqInit.body.buffer instanceof ArrayBuffer) {
					body = reqInit.body as Uint8Array<ArrayBuffer>;
				} else {
					const copy = new Uint8Array(reqInit.body.byteLength);
					copy.set(reqInit.body);
					body = copy;
				}
			}
		}
		let preservedContentType: string | null = reqInit?.contentType ?? null;
		if (!preservedContentType && reqInit?.headers) {
			const initHeaders = reqInit.headers;
			for (const k in initHeaders) {
				if (!Object.prototype.hasOwnProperty.call(initHeaders, k)) continue;
				if (
					k.length === 12 &&
					(k === 'content-type' ||
						((k.charCodeAt(0) | 32) === 99 &&
							(k.charCodeAt(1) | 32) === 111 &&
							(k.charCodeAt(2) | 32) === 110 &&
							(k.charCodeAt(3) | 32) === 116 &&
							(k.charCodeAt(4) | 32) === 101 &&
							(k.charCodeAt(5) | 32) === 110 &&
							(k.charCodeAt(6) | 32) === 116 &&
							k.charCodeAt(7) === 45 &&
							(k.charCodeAt(8) | 32) === 116 &&
							(k.charCodeAt(9) | 32) === 121 &&
							(k.charCodeAt(10) | 32) === 112 &&
							(k.charCodeAt(11) | 32) === 101))
				) {
					const v = initHeaders[k];
					if (v) {
						preservedContentType = v;
						break;
					}
				}
			}
		}

		const initialOrigin = currentUrl.origin;
		for (let hop = 0; hop <= 10; hop++) {
			throwIfAborted();
			const headers: RawHeaders = [];
			let hasAccept = false;
			let hasAcceptLanguage = false;
			let hasUserAgent = false;
			let hasCookie = false;
			let hasContentType = false;
			let hasReferer = false;
			let hasOrigin = false;
			let hasSecFetchSite = false;
			let hasSecFetchMode = false;
			let hasSecFetchDest = false;
			let hasSecFetchUser = false;
			let hasUpgradeInsecure = false;
			let hasSecChUa = false;
			let hasSecChUaMobile = false;
			let hasSecChUaPlatform = false;
			if (reqInit?.headers) {
				const isSameOriginHop =
					hop === 0 || currentUrl.origin === initialOrigin;
				const initHeaders = reqInit.headers;
				for (const k in initHeaders) {
					if (!Object.prototype.hasOwnProperty.call(initHeaders, k)) continue;
					const v = initHeaders[k];
					let lower: string;
					switch (k) {
						case 'accept':
						case 'Accept':
							hasAccept = true;
							lower = 'accept';
							break;
						case 'accept-language':
						case 'Accept-Language':
							hasAcceptLanguage = true;
							lower = 'accept-language';
							break;
						case 'user-agent':
						case 'User-Agent':
							hasUserAgent = true;
							lower = 'user-agent';
							break;
						case 'cookie':
						case 'Cookie':
							lower = 'cookie';
							if (hop > 0) continue;
							hasCookie = true;
							break;
						case 'content-type':
						case 'Content-Type':
							lower = 'content-type';
							if (hop > 0 && body === null) continue;
							hasContentType = true;
							break;
						case 'referer':
						case 'Referer':
							hasReferer = true;
							lower = 'referer';
							break;
						case 'origin':
						case 'Origin':
							hasOrigin = true;
							lower = 'origin';
							break;
						case 'sec-fetch-site':
						case 'Sec-Fetch-Site':
							hasSecFetchSite = true;
							lower = 'sec-fetch-site';
							break;
						case 'sec-fetch-mode':
						case 'Sec-Fetch-Mode':
							hasSecFetchMode = true;
							lower = 'sec-fetch-mode';
							break;
						case 'sec-fetch-dest':
						case 'Sec-Fetch-Dest':
							hasSecFetchDest = true;
							lower = 'sec-fetch-dest';
							break;
						case 'sec-fetch-user':
						case 'Sec-Fetch-User':
							hasSecFetchUser = true;
							lower = 'sec-fetch-user';
							break;
						case 'upgrade-insecure-requests':
						case 'Upgrade-Insecure-Requests':
							hasUpgradeInsecure = true;
							lower = 'upgrade-insecure-requests';
							break;
						case 'sec-ch-ua':
						case 'Sec-CH-UA':
							hasSecChUa = true;
							lower = 'sec-ch-ua';
							break;
						case 'sec-ch-ua-mobile':
						case 'Sec-CH-UA-Mobile':
							hasSecChUaMobile = true;
							lower = 'sec-ch-ua-mobile';
							break;
						case 'sec-ch-ua-platform':
						case 'Sec-CH-UA-Platform':
							hasSecChUaPlatform = true;
							lower = 'sec-ch-ua-platform';
							break;
						case 'authorization':
						case 'Authorization':
							lower = 'authorization';
							if (hop > 0 && !isSameOriginHop) continue;
							break;
						case 'proxy-authorization':
						case 'Proxy-Authorization':
							lower = 'proxy-authorization';
							if (hop > 0 && !isSameOriginHop) continue;
							break;
						default:
							lower = k.toLowerCase();
							if (hop > 0) {
								if (lower === 'cookie') continue;
								if (lower === 'content-type' && body === null) continue;
								if (
									!isSameOriginHop &&
									(lower === 'authorization' || lower === 'proxy-authorization')
								) {
									continue;
								}
							}
							if (lower === 'accept') hasAccept = true;
							else if (lower === 'accept-language') hasAcceptLanguage = true;
							else if (lower === 'user-agent') hasUserAgent = true;
							else if (lower === 'cookie') hasCookie = true;
							else if (lower === 'content-type') hasContentType = true;
							else if (lower === 'referer') hasReferer = true;
							else if (lower === 'origin') hasOrigin = true;
							else if (lower === 'sec-fetch-site') hasSecFetchSite = true;
							else if (lower === 'sec-fetch-mode') hasSecFetchMode = true;
							else if (lower === 'sec-fetch-dest') hasSecFetchDest = true;
							else if (lower === 'sec-fetch-user') hasSecFetchUser = true;
							else if (lower === 'upgrade-insecure-requests')
								hasUpgradeInsecure = true;
							else if (lower === 'sec-ch-ua') hasSecChUa = true;
							else if (lower === 'sec-ch-ua-mobile') hasSecChUaMobile = true;
							else if (lower === 'sec-ch-ua-platform')
								hasSecChUaPlatform = true;
							break;
					}
					void lower;
					headers.push([k, v]);
				}
			}
			if (body !== null && !hasContentType) {
				if (preservedContentType) {
					headers.push(['content-type', preservedContentType]);
				} else if (method === 'POST') {
					headers.push([
						'content-type',
						typeof body === 'string'
							? 'application/x-www-form-urlencoded'
							: 'application/octet-stream',
					]);
				}
			}
			if (!hasAccept && reqInit?.acceptDefault) {
				headers.push(['accept', reqInit.acceptDefault]);
			}
			if (!hasAcceptLanguage) {
				headers.push(['accept-language', buildAcceptLanguage()]);
			}
			const ua =
				this.config.userAgent ||
				(typeof navigator !== 'undefined' ? navigator.userAgent : '');
			if (!hasUserAgent && ua) {
				headers.push(['user-agent', ua]);
			}
			let refUrl: URL | null = null;
			if (reqInit?.referer && reqInit.referer.indexOf(':') !== -1) {
				try {
					const parsedRef = new URL(reqInit.referer);
					if (
						parsedRef.protocol === 'http:' ||
						parsedRef.protocol === 'https:'
					) {
						refUrl = parsedRef;
					}
				} catch {
					refUrl = null;
				}
			}
			if (!hasReferer && refUrl) {
				const refHeader =
					refUrl.origin === currentUrl.origin
						? stripHash(refUrl.href)
						: `${refUrl.origin}/`;
				headers.push(['referer', refHeader]);
			}
			if (
				!hasOrigin &&
				refUrl &&
				((method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') ||
					(reqInit?.fetchMode === 'cors' &&
						refUrl.origin !== currentUrl.origin))
			) {
				headers.push(['origin', refUrl.origin]);
			}
			if (!hasSecFetchSite) {
				let secSite = 'none';
				if (refUrl) {
					if (refUrl.origin === currentUrl.origin) {
						secSite = 'same-origin';
					} else {
						const refD1 = refUrl.hostname.lastIndexOf('.');
						const refD2 =
							refD1 <= 0 ? -1 : refUrl.hostname.lastIndexOf('.', refD1 - 1);
						const refParts =
							refD2 === -1 ? refUrl.hostname : refUrl.hostname.slice(refD2 + 1);
						const curD1 = currentUrl.hostname.lastIndexOf('.');
						const curD2 =
							curD1 <= 0 ? -1 : currentUrl.hostname.lastIndexOf('.', curD1 - 1);
						const curParts =
							curD2 === -1
								? currentUrl.hostname
								: currentUrl.hostname.slice(curD2 + 1);
						secSite =
							refUrl.protocol === currentUrl.protocol && refParts === curParts
								? 'same-site'
								: 'cross-site';
					}
				}
				headers.push(['sec-fetch-site', secSite]);
			}
			if (!hasSecFetchMode && reqInit?.fetchMode) {
				headers.push(['sec-fetch-mode', reqInit.fetchMode]);
			}
			if (!hasSecFetchDest && reqInit?.fetchDest) {
				headers.push(['sec-fetch-dest', reqInit.fetchDest]);
			}
			if (
				!hasSecFetchUser &&
				reqInit?.fetchMode === 'navigate' &&
				reqInit?.fetchDest === 'document' &&
				reqInit?.fetchUser
			) {
				headers.push(['sec-fetch-user', '?1']);
			}
			if (
				!hasUpgradeInsecure &&
				reqInit?.fetchMode === 'navigate' &&
				reqInit?.fetchDest === 'document'
			) {
				headers.push(['upgrade-insecure-requests', '1']);
			}
			if (ua && currentUrl.protocol === 'https:') {
				const chromeMatch = /Chrome\/(\d+)/.exec(ua);
				if (chromeMatch) {
					const major = chromeMatch[1];
					if (!hasSecChUa) {
						headers.push([
							'sec-ch-ua',
							`"Google Chrome";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
						]);
					}
					if (!hasSecChUaMobile) {
						headers.push([
							'sec-ch-ua-mobile',
							/Mobile|Android/i.test(ua) ? '?1' : '?0',
						]);
					}
					if (!hasSecChUaPlatform) {
						const plat =
							ua.indexOf('Windows') !== -1 || /Windows/i.test(ua)
								? '"Windows"'
								: ua.indexOf('Mac OS X') !== -1 ||
									  ua.indexOf('Macintosh') !== -1 ||
									  /Mac OS X|Macintosh/i.test(ua)
									? '"macOS"'
									: ua.indexOf('Android') !== -1 || /Android/i.test(ua)
										? '"Android"'
										: '"Linux"';
						headers.push(['sec-ch-ua-platform', plat]);
					}
				}
			}
			if (!hasCookie && (this.isReady || this.directOnly)) {
				const cookieVal = await this.cookies
					.get(currentUrl.href)
					.catch(() => '');
				if (cookieVal) headers.push(['cookie', cookieVal]);
			}

			const origHostname = normalizeHostname(currentUrl.hostname);
			const mappedIp = this.localHosts.resolve(origHostname);
			const effectiveHost = mappedIp ?? origHostname;
			const isLocalTarget = isLoopbackHost(effectiveHost);

			let res: {
				status: number;
				statusText?: string;
				headers: RawHeaders | Record<string, string | string[]>;
				body: unknown;
			} | null = null;

			if (
				(isLocalTarget || mappedIp !== null) &&
				(this.loopbackHandler || this.loopbackRouter)
			) {
				const loopbackHeaders: Record<string, string> = Object.create(null);
				let hasHostHeader = false;
				for (const [k, v] of headers) {
					if (
						k.length === 4 &&
						(k === 'host' ||
							((k.charCodeAt(0) | 32) === 104 &&
								(k.charCodeAt(1) | 32) === 111 &&
								(k.charCodeAt(2) | 32) === 115 &&
								(k.charCodeAt(3) | 32) === 116))
					)
						hasHostHeader = true;
					loopbackHeaders[k] = v;
				}
				// Always preserve the original Host header when routing through loopback.
				if (!hasHostHeader) {
					loopbackHeaders.Host = currentUrl.host;
				}
				let bodyBytes: Uint8Array | undefined;
				if (typeof body === 'string') {
					bodyBytes = UTF8_ENCODER.encode(body);
				} else if (body instanceof Uint8Array) {
					bodyBytes = body;
				}
				const loopbackReq: LoopbackHttpRequest = {
					url: currentUrl.href,
					method,
					headers: loopbackHeaders,
					body: bodyBytes,
				};
				let localResp: Response | null = null;
				if (this.loopbackHandler) {
					localResp = await this.loopbackHandler(loopbackReq);
				}
				if (!localResp && this.loopbackRouter) {
					localResp = await this.loopbackRouter.dispatchHttp(
						loopbackReq,
						this.localHosts,
					);
				}
				if (localResp) {
					const rawLocalHeaders: RawHeaders = [];
					const getSetCookie = (
						localResp.headers as Headers & { getSetCookie?: () => string[] }
					).getSetCookie;
					const multiCookies =
						typeof getSetCookie === 'function'
							? getSetCookie.call(localResp.headers)
							: null;
					localResp.headers.forEach((v, k) => {
						if (
							multiCookies &&
							k.length === 10 &&
							(k === 'set-cookie' ||
								((k.charCodeAt(0) | 32) === 115 &&
									(k.charCodeAt(1) | 32) === 101 &&
									(k.charCodeAt(2) | 32) === 116 &&
									k.charCodeAt(3) === 45 &&
									(k.charCodeAt(4) | 32) === 99 &&
									(k.charCodeAt(5) | 32) === 111 &&
									(k.charCodeAt(6) | 32) === 111 &&
									(k.charCodeAt(7) | 32) === 107 &&
									(k.charCodeAt(8) | 32) === 105 &&
									(k.charCodeAt(9) | 32) === 101))
						)
							return;
						rawLocalHeaders.push([k, v]);
					});
					if (multiCookies) {
						for (const c of multiCookies) {
							rawLocalHeaders.push(['set-cookie', c]);
						}
					}
					const localBody = new Uint8Array(await localResp.arrayBuffer());
					res = {
						status: localResp.status,
						statusText: localResp.statusText,
						headers: rawLocalHeaders,
						body: localBody,
					};
				}
			}

			if (
				!res &&
				(reqInit?.useNativeBridge ?? this.useNativeBridge) &&
				!reqInit?.transport &&
				hasNativeBridge()
			) {
				let nativeUrl = currentUrl;
				const nativeHeaders: Record<string, string> = Object.create(null);
				for (const [k, v] of headers) {
					const existing = nativeHeaders[k];
					if (existing === undefined) {
						nativeHeaders[k] = v;
					} else if (
						k.length === 6 &&
						(k === 'cookie' ||
							((k.charCodeAt(0) | 32) === 99 &&
								(k.charCodeAt(1) | 32) === 111 &&
								(k.charCodeAt(2) | 32) === 111 &&
								(k.charCodeAt(3) | 32) === 107 &&
								(k.charCodeAt(4) | 32) === 105 &&
								(k.charCodeAt(5) | 32) === 101))
					) {
						nativeHeaders[k] = `${existing}; ${v}`;
					} else {
						nativeHeaders[k] = `${existing}, ${v}`;
					}
				}
				if (mappedIp !== null) {
					const rewritten = new URL(currentUrl.href);
					rewritten.hostname =
						mappedIp.includes(':') && !mappedIp.startsWith('[')
							? `[${mappedIp}]`
							: mappedIp;
					nativeUrl = rewritten;
					let hasHost = false;
					for (const k in nativeHeaders) {
						if (
							k.length === 4 &&
							(k === 'host' ||
								((k.charCodeAt(0) | 32) === 104 &&
									(k.charCodeAt(1) | 32) === 111 &&
									(k.charCodeAt(2) | 32) === 115 &&
									(k.charCodeAt(3) | 32) === 116))
						) {
							hasHost = true;
							break;
						}
					}
					if (!hasHost) {
						nativeHeaders.Host = currentUrl.host;
					}
				}
				const nativeBody =
					typeof body === 'string' || body instanceof Uint8Array
						? body
						: undefined;
				try {
					const nativeRes = await nativeFetch(nativeUrl.href, {
						method,
						headers: nativeHeaders,
						body: nativeBody,
					});
					if (nativeRes && !nativeRes.error && nativeRes.status > 0) {
						if (nativeRes.finalUrl && nativeRes.finalUrl !== currentUrl.href) {
							try {
								const resolved = new URL(nativeRes.finalUrl);
								if (
									resolved.protocol === 'http:' ||
									resolved.protocol === 'https:'
								) {
									currentUrl = resolved;
									reqInit?.onRedirect?.(currentUrl.href);
								}
							} catch {
								// keep currentUrl if finalUrl cannot be parsed
							}
						}
						const nativeRespHeaders: RawHeaders = [];
						if (nativeRes.headers && typeof nativeRes.headers === 'object') {
							const hdrs = nativeRes.headers as Record<
								string,
								string | string[] | undefined
							>;
							for (const k in hdrs) {
								if (!Object.prototype.hasOwnProperty.call(hdrs, k)) continue;
								const v = hdrs[k];
								if (v === undefined) continue;
								if (Array.isArray(v)) {
									for (let i = 0; i < v.length; i++) {
										const item = v[i];
										nativeRespHeaders.push([
											k,
											typeof item === 'string' ? item : String(item),
										]);
									}
								} else {
									nativeRespHeaders.push([
										k,
										typeof v === 'string' ? v : String(v),
									]);
								}
							}
						}
						if (
							nativeRes.contentType &&
							!nativeRespHeaders.some(
								([k]) =>
									k.length === 12 &&
									(k === 'content-type' ||
										((k.charCodeAt(0) | 32) === 99 &&
											(k.charCodeAt(1) | 32) === 111 &&
											(k.charCodeAt(2) | 32) === 110 &&
											(k.charCodeAt(3) | 32) === 116 &&
											(k.charCodeAt(4) | 32) === 101 &&
											(k.charCodeAt(5) | 32) === 110 &&
											(k.charCodeAt(6) | 32) === 116 &&
											k.charCodeAt(7) === 45 &&
											(k.charCodeAt(8) | 32) === 116 &&
											(k.charCodeAt(9) | 32) === 121 &&
											(k.charCodeAt(10) | 32) === 112 &&
											(k.charCodeAt(11) | 32) === 101)),
							)
						) {
							nativeRespHeaders.push(['content-type', nativeRes.contentType]);
						}
						res = {
							status: nativeRes.status,
							statusText: '',
							headers: nativeRespHeaders,
							body: decodeNativeBody(nativeRes.bodyBase64),
						};
					}
				} catch {
					// fall back to activeTransport on native bridge failure
				}
			}

			if (!res) {
				try {
					await ensureTransportReady();
					throwIfAborted();
					let transportUrl = currentUrl;
					const transportHeaders = headers;
					if (mappedIp !== null) {
						const rewritten = new URL(currentUrl.href);
						rewritten.hostname =
							mappedIp.includes(':') && !mappedIp.startsWith('[')
								? `[${mappedIp}]`
								: mappedIp;
						transportUrl = rewritten;
						const hasHost = transportHeaders.some(
							([k]) =>
								k.length === 4 &&
								(k === 'host' ||
									((k.charCodeAt(0) | 32) === 104 &&
										(k.charCodeAt(1) | 32) === 111 &&
										(k.charCodeAt(2) | 32) === 115 &&
										(k.charCodeAt(3) | 32) === 116)),
						);
						if (!hasHost) {
							transportHeaders.push(['Host', currentUrl.host]);
						}
					}
					// Guard against oversized request header blocks (such as H3 64 KiB cap).
					let totalHeaderBytes = 0;
					let topHeaderName = '';
					let topHeaderBytes = 0;
					for (const [k, v] of transportHeaders) {
						const entryBytes = k.length + v.length + 32;
						totalHeaderBytes += entryBytes;
						if (entryBytes > topHeaderBytes) {
							topHeaderBytes = entryBytes;
							topHeaderName = k;
						}
					}
					if (totalHeaderBytes > 48 * 1024) {
						console.warn(
							`[stomp] Oversized request headers (${totalHeaderBytes} B) to ${currentUrl.origin}${currentUrl.pathname}; largest header ${topHeaderName} (${topHeaderBytes} B)`,
						);
						for (let i = 0; i < transportHeaders.length; i++) {
							const entry = transportHeaders[i];
							const hk = entry[0];
							const hv = entry[1];
							if (
								hv.length > 32 * 1024 &&
								hk.length === 6 &&
								(hk === 'cookie' ||
									((hk.charCodeAt(0) | 32) === 99 &&
										(hk.charCodeAt(1) | 32) === 111 &&
										(hk.charCodeAt(2) | 32) === 111 &&
										(hk.charCodeAt(3) | 32) === 107 &&
										(hk.charCodeAt(4) | 32) === 105 &&
										(hk.charCodeAt(5) | 32) === 101))
							) {
								let cut = hv.lastIndexOf('; ', 32 * 1024);
								if (cut < 0) cut = 32 * 1024;
								transportHeaders[i] = [hk, hv.slice(0, cut)];
							}
						}
					}
					if (signal?.aborted) throw makeAbortError();
					const reqPromise = activeTransport.request(
						transportUrl,
						method,
						body,
						transportHeaders,
						signal,
					);
					if (signal) {
						res = await new Promise<Awaited<typeof reqPromise>>(
							(resolve, reject) => {
								let aborted = false;
								const onAbort = () => {
									aborted = true;
									reject(makeAbortError());
								};
								signal.addEventListener('abort', onAbort, { once: true });
								reqPromise.then(
									(val) => {
										signal.removeEventListener('abort', onAbort);
										if (aborted) {
											if (val.body instanceof ReadableStream) {
												val.body.cancel().catch(() => {});
											}
											return;
										}
										resolve(val);
									},
									(err) => {
										signal.removeEventListener('abort', onAbort);
										if (!aborted) reject(err);
									},
								);
							},
						);
					} else {
						res = await reqPromise;
					}
				} catch (err) {
					if ((err as { name?: string } | null)?.name !== 'AbortError') {
						emitRequestLog(0, null, currentUrl.href, {
							error: err instanceof Error ? err.message : String(err),
							kind: 'transport',
						});
					}
					throw err;
				}
			}
			throwIfAborted();

			let locationHeader: string | undefined;
			const setCookies: string[] = [];
			const responseHeaders: Record<string, string> = Object.create(null);
			const pushHeader = (k: string, v: string) => {
				const lower = fastLowerHeaderName(k);
				if (lower === 'set-cookie') {
					setCookies.push(v);
					return;
				}
				if (lower === 'location' && !locationHeader) {
					locationHeader = v;
				}
				responseHeaders[lower] =
					lower in responseHeaders ? `${responseHeaders[lower]}, ${v}` : v;
			};

			if (Array.isArray(res.headers)) {
				for (const [k, v] of res.headers) {
					pushHeader(k, v);
				}
			} else if (
				res.headers &&
				typeof (res.headers as unknown as { forEach?: unknown }).forEach ===
					'function'
			) {
				const hdrObj = res.headers as unknown as Headers & {
					getSetCookie?: () => string[];
				};
				const multiCookies =
					typeof hdrObj.getSetCookie === 'function'
						? hdrObj.getSetCookie()
						: null;
				hdrObj.forEach((v, k) => {
					if (
						multiCookies &&
						k.length === 10 &&
						(k === 'set-cookie' ||
							((k.charCodeAt(0) | 32) === 115 &&
								(k.charCodeAt(1) | 32) === 101 &&
								(k.charCodeAt(2) | 32) === 116 &&
								k.charCodeAt(3) === 45 &&
								(k.charCodeAt(4) | 32) === 99 &&
								(k.charCodeAt(5) | 32) === 111 &&
								(k.charCodeAt(6) | 32) === 111 &&
								(k.charCodeAt(7) | 32) === 107 &&
								(k.charCodeAt(8) | 32) === 105 &&
								(k.charCodeAt(9) | 32) === 101))
					)
						return;
					pushHeader(k, v);
				});
				if (multiCookies) {
					for (const c of multiCookies) pushHeader('set-cookie', c);
				}
			} else if (res.headers && typeof res.headers === 'object') {
				const hdrs = res.headers as Record<string, string | string[]>;
				for (const k in hdrs) {
					if (!Object.prototype.hasOwnProperty.call(hdrs, k)) continue;
					const v = hdrs[k];
					if (v === undefined) continue;
					if (Array.isArray(v)) {
						for (let i = 0; i < v.length; i++) pushHeader(k, v[i]);
					} else {
						pushHeader(k, v);
					}
				}
			}
			if (setCookies.length > 0 && (this.isReady || this.directOnly)) {
				await this.cookies.set(currentUrl.href, setCookies).catch(() => {});
			}

			if (isRedirectStatus(res.status) && locationHeader && hop < 10) {
				let nextUrl: URL;
				try {
					nextUrl = new URL(locationHeader, currentUrl);
				} catch {
					throw new TypeError(`Invalid redirect URL: ${locationHeader}`);
				}
				if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
					throw new TypeError(
						`Unsupported redirect URL scheme for transport fetch: ${nextUrl.protocol}`,
					);
				}
				currentUrl = nextUrl;
				reqInit?.onRedirect?.(currentUrl.href);
				if (
					res.status === 303 ||
					((res.status === 301 || res.status === 302) && method === 'POST')
				) {
					method = 'GET';
					body = null;
					preservedContentType = null;
				}
				continue;
			}

			if (reqInit?.stream && res.body instanceof ReadableStream) {
				const parsedLen = Number.parseInt(
					responseHeaders['content-length'] ?? '',
					10,
				);
				emitRequestLog(
					res.status,
					Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null,
					currentUrl.href,
				);
				return {
					status: res.status,
					statusText: res.statusText ?? '',
					url: currentUrl.href,
					headers: responseHeaders,
					body: EMPTY_BYTES,
					bodyStream: res.body,
				};
			}

			let rawBytes: Uint8Array;
			if (res.body instanceof ReadableStream) {
				if (signal) {
					const stream = res.body;
					if (signal.aborted) {
						stream.cancel().catch(() => {});
						throw makeAbortError();
					}
					const reader = stream.getReader();
					try {
						rawBytes = await new Promise<Uint8Array>((resolve, reject) => {
							let settled = false;
							const chunks: Uint8Array[] = [];
							let total = 0;
							const finishReject = (err: unknown) => {
								if (settled) return;
								settled = true;
								signal.removeEventListener('abort', onAbort);
								reject(err);
							};
							const onAbort = () => {
								reader.cancel().catch(() => {});
								finishReject(makeAbortError());
							};
							signal.addEventListener('abort', onAbort, { once: true });
							const pump = (): void => {
								reader.read().then(({ done, value }) => {
									if (settled) return;
									if (done) {
										settled = true;
										signal.removeEventListener('abort', onAbort);
										if (chunks.length === 0) {
											resolve(EMPTY_BYTES);
										} else if (chunks.length === 1) {
											resolve(chunks[0]!);
										} else {
											const merged = new Uint8Array(total);
											let offset = 0;
											for (let i = 0; i < chunks.length; i++) {
												const c = chunks[i]!;
												merged.set(c, offset);
												offset += c.byteLength;
											}
											resolve(merged);
										}
										return;
									}
									if (value && value.byteLength > 0) {
										chunks.push(value);
										total += value.byteLength;
									}
									pump();
								}, finishReject);
							};
							pump();
						});
					} finally {
						try {
							reader.releaseLock();
						} catch {
							// Already released or pending cancel owns lock.
						}
					}
				} else {
					rawBytes = new Uint8Array(await new Response(res.body).arrayBuffer());
				}
			} else if (res.body instanceof Uint8Array) {
				rawBytes = res.body;
			} else if (res.body instanceof ArrayBuffer) {
				rawBytes = new Uint8Array(res.body);
			} else if (ArrayBuffer.isView(res.body)) {
				rawBytes = new Uint8Array(
					res.body.buffer,
					res.body.byteOffset,
					res.body.byteLength,
				);
			} else if (typeof res.body === 'string') {
				rawBytes = UTF8_ENCODER.encode(res.body);
			} else if (
				res.body &&
				typeof (res.body as { arrayBuffer?: unknown }).arrayBuffer ===
					'function'
			) {
				rawBytes = new Uint8Array(await (res.body as Blob).arrayBuffer());
			} else {
				rawBytes = EMPTY_BYTES;
			}

			emitRequestLog(res.status, rawBytes.byteLength, currentUrl.href);
			const result: WorkerBinaryFetchResult = {
				status: res.status,
				statusText: res.statusText ?? '',
				url: currentUrl.href,
				headers: responseHeaders,
				body: rawBytes,
			};
			if (
				isCacheableStatic &&
				res.status === 200 &&
				rawBytes.byteLength > 0 &&
				rawBytes.byteLength <= 4 * 1024 * 1024
			) {
				let hasSetCookie = false;
				for (const k in responseHeaders) {
					if (
						k.length === 10 &&
						(k === 'set-cookie' ||
							((k.charCodeAt(0) | 32) === 115 &&
								(k.charCodeAt(1) | 32) === 101 &&
								(k.charCodeAt(2) | 32) === 116 &&
								k.charCodeAt(3) === 45 &&
								(k.charCodeAt(4) | 32) === 99 &&
								(k.charCodeAt(5) | 32) === 111 &&
								(k.charCodeAt(6) | 32) === 111 &&
								(k.charCodeAt(7) | 32) === 107 &&
								(k.charCodeAt(8) | 32) === 105 &&
								(k.charCodeAt(9) | 32) === 101))
					) {
						hasSetCookie = true;
						break;
					}
				}
				const rawCc = hasSetCookie
					? ''
					: String(responseHeaders['cache-control'] ?? '');
				let ccBlocked = hasSetCookie;
				let cc = '';
				if (!ccBlocked && rawCc) {
					switch (rawCc) {
						case 'no-store':
						case 'no-cache':
						case 'private':
						case 'no-store, no-cache':
						case 'no-cache, no-store':
						case 'private, no-cache':
						case 'private, no-store':
						case 'no-cache, no-store, must-revalidate':
							ccBlocked = true;
							break;
						case 'public':
						case 'immutable':
						case 'must-revalidate':
							cc = rawCc;
							break;
						default:
							cc = rawCc.toLowerCase();
							if (
								cc.includes('no-store') ||
								cc.includes('private') ||
								cc.includes('no-cache')
							) {
								ccBlocked = true;
							}
							break;
					}
				}
				if (!ccBlocked) {
					const parsedSec = cc ? parseMaxAge(cc) : null;
					if (
						parsedSec !== null &&
						Number.isFinite(parsedSec) &&
						parsedSec <= 0
					) {
						// max-age=0: do not store in shadow cache
					} else {
						let ttlMs = 5 * 60_000;
						if (cc.includes('immutable')) {
							ttlMs = 60 * 60_000;
						} else if (parsedSec !== null && Number.isFinite(parsedSec)) {
							ttlMs = Math.min(3600_000, Math.max(60_000, parsedSec * 1000));
						}
						const expiresAt = Date.now() + ttlMs;
						this.#storeShadowMemCache(currentUrl.href, result, ttlMs);
						if (typeof caches !== 'undefined') {
							void this.#openShadowDiskCache()
								.then((disk) => {
									if (!disk) return;
									const headers: Record<string, string> = {
										'x-stomp-expires': String(expiresAt),
									};
									const ct = responseHeaders['content-type'];
									if (ct) headers['content-type'] = String(ct);
									return disk.put(
										currentUrl.href,
										new Response(rawBytes.slice(), { status: 200, headers }),
									);
								})
								.catch(() => {});
						}
					}
				}
			}
			return result;
		}
		emitRequestLog(500, 0, currentUrl.href, {
			error: 'Too Many Redirects',
		});
		return {
			status: 500,
			statusText: 'Too Many Redirects',
			url: currentUrl.href,
			headers: {},
			body: EMPTY_BYTES,
		};
	}
	async #shadowFetch(
		targetUrl: string,
		reqInit?: ShadowNavigateInit & {
			acceptDefault?: string;
			referer?: string;
			fetchDest?: string;
			fetchMode?: string;
			fetchUser?: boolean;
			transport?: ProxyTransport;
			onRedirect?: (nextUrl: string) => void;
			onRequest?: (info: RequestEvent) => void;
		},
	): Promise<{ text: string; finalUrl: string; status: number }> {
		const isDocGet =
			(!reqInit?.method || fastUpperMethod(reqInit.method) === 'GET') &&
			!reqInit?.body &&
			reqInit?.fetchDest === 'document';
		if (isDocGet) {
			const prefetched = this.#shadowPrefetchHtml.get(targetUrl);
			if (prefetched) {
				this.#shadowPrefetchHtml.delete(targetUrl);
				if (Date.now() < prefetched.expiresAt) {
					return {
						text: prefetched.html,
						finalUrl: prefetched.url,
						status: prefetched.status,
					};
				}
			}
		}
		const res = await this.#shadowFetchRaw(targetUrl, reqInit);
		return {
			text: UTF8_DECODER.decode(res.body),
			finalUrl: res.url,
			status: res.status,
		};
	}
	/**
	 * Prefetches a page's HTML and up to 16 critical static assets
	 * (stylesheets, preloads, and scripts) into the shadow in-memory cache so
	 * clicking a homepage button renders immediately.
	 */
	async prefetchShadowPage(targetUrl: string): Promise<void> {
		if (this.#closed || !isHttpPrefix(targetUrl)) return;
		const existing = this.#shadowPrefetchHtml.get(targetUrl);
		if (existing && Date.now() < existing.expiresAt) return;
		let htmlRes: { text: string; finalUrl: string; status: number };
		try {
			htmlRes = await this.#shadowFetch(targetUrl, {
				acceptDefault:
					'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
				fetchDest: 'document',
				fetchMode: 'navigate',
			});
		} catch {
			return;
		}
		if (this.#closed || htmlRes.status !== 200 || !htmlRes.text) return;
		if (this.#shadowPrefetchHtml.size >= 16) {
			const oldest = this.#shadowPrefetchHtml.keys().next().value;
			if (oldest !== undefined) this.#shadowPrefetchHtml.delete(oldest);
		}
		this.#shadowPrefetchHtml.set(targetUrl, {
			html: htmlRes.text,
			url: htmlRes.finalUrl || targetUrl,
			status: htmlRes.status,
			expiresAt: Date.now() + 45_000,
		});
		const baseUrl = htmlRes.finalUrl || targetUrl;
		const assets: Array<{ url: string; dest: 'script' | 'style' | 'font' }> =
			[];
		const seen = new Set<string>();
		const addAsset = (raw: string, dest: 'script' | 'style' | 'font') => {
			if (assets.length >= 24 || !raw) return;
			try {
				const abs = new URL(raw, baseUrl).href;
				if (!isHttpPrefix(abs) || seen.has(abs)) return;
				seen.add(abs);
				assets.push({ url: abs, dest });
			} catch {
				// Ignore invalid URLs.
			}
		};
		PRELOAD_LINK_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = PRELOAD_LINK_RE.exec(htmlRes.text)) && assets.length < 24) {
			const tag = m[0];
			const rawRel = PRELOAD_REL_RE.exec(tag)?.[1] ?? '';
			if (rawRel.length < 7) continue;
			let relKind = 0;
			switch (rawRel) {
				case 'stylesheet':
					relKind = 1;
					break;
				case 'preload':
				case 'modulepreload':
					relKind = 2;
					break;
				case 'preconnect':
				case 'dns-prefetch':
				case 'canonical':
				case 'alternate':
				case 'manifest':
				case 'apple-touch-icon':
				case 'shortcut icon':
					continue;
				default: {
					const rel = rawRel.toLowerCase();
					if (rel.includes('stylesheet')) relKind = 1;
					else if (rel.includes('preload')) relKind = 2;
					break;
				}
			}
			if (relKind === 1) {
				const href = PRELOAD_HREF_RE.exec(tag)?.[1];
				if (href) addAsset(href, 'style');
			} else if (relKind === 2) {
				const as = (PRELOAD_AS_RE.exec(tag)?.[1] ?? '').toLowerCase();
				if (as === 'script' || as === 'style' || as === 'font') {
					const href = PRELOAD_HREF_RE.exec(tag)?.[1];
					if (href) addAsset(href, as);
				}
			}
		}
		PRELOAD_SCRIPT_RE.lastIndex = 0;
		while ((m = PRELOAD_SCRIPT_RE.exec(htmlRes.text)) && assets.length < 24) {
			addAsset(m[1], 'script');
		}
		let cursor = 0;
		const worker = async () => {
			while (!this.#closed && cursor < assets.length) {
				const item = assets[cursor++];
				try {
					const decision = await this.#shadowBlockerDecide(
						item.url,
						baseUrl,
						item.dest,
						'GET',
					);
					if (decision?.block) continue;
					await this.#shadowFetchRaw(item.url, {
						fetchDest: item.dest,
						referer: baseUrl,
					});
				} catch {
					// Ignore prefetch errors.
				}
			}
		};
		const workers = Array.from({ length: Math.min(12, assets.length) }, () =>
			worker(),
		);
		await Promise.all(workers);
	}
	/**
	 * Pre-opens a Wisp WebSocket ahead of page script execution so the matching
	 * `connectWebSocket()` call adopts the live socket and buffered greeting frames
	 * with zero handshake RTT.
	 */
	prewarmShadowWebSocket(wsUrl: string, origin?: string, ttlMs = 45_000): void {
		if (this.#closed || !wsUrl || wsUrl.indexOf(':') === -1) return;
		let parsedWs: URL;
		try {
			parsedWs = new URL(wsUrl);
		} catch {
			return;
		}
		if (parsedWs.protocol !== 'wss:' && parsedWs.protocol !== 'ws:') return;
		const key = parsedWs.href;
		const existing = this.#hotWebSockets.get(key);
		if (existing && !existing.closed && !existing.error) return;
		if (existing) {
			if (existing.timer !== null) clearTimeout(existing.timer);
			this.#hotWebSockets.delete(key);
		}
		if (this.#hotWebSockets.size >= 8) {
			const oldestKey = this.#hotWebSockets.keys().next().value;
			if (oldestKey !== undefined) {
				const oldest = this.#hotWebSockets.get(oldestKey);
				this.#hotWebSockets.delete(oldestKey);
				if (oldest) {
					if (oldest.timer !== null) clearTimeout(oldest.timer);
					try {
						oldest.closeFn(1000, 'evicted');
					} catch {
						// ignore
					}
				}
			}
		}

		const httpUrl = new URL(parsedWs.href);
		httpUrl.protocol = parsedWs.protocol === 'wss:' ? 'https:' : 'http:';
		const resolvedOrigin =
			origin && origin !== 'null' ? origin : httpUrl.origin;

		const entry: {
			sendFn: (data: string | ArrayBuffer | Blob) => void;
			closeFn: (code: number, reason: string) => void;
			open: boolean;
			openProtocol: string;
			openExtensions: string;
			buffered: Array<string | ArrayBuffer | Blob | Uint8Array>;
			closed: boolean;
			closeCode: number;
			closeReason: string;
			error: string | null;
			onopen?: (protocol: string, extensions: string) => void;
			onmessage?: (data: string | ArrayBuffer | Blob | Uint8Array) => void;
			onclose?: (code: number, reason: string) => void;
			onerror?: (message: string) => void;
			timer: ReturnType<typeof setTimeout> | null;
		} = {
			sendFn: () => {
				// replaced once transport.connect returns
			},
			closeFn: () => {
				// replaced once transport.connect returns
			},
			open: false,
			openProtocol: '',
			openExtensions: '',
			buffered: [],
			closed: false,
			closeCode: 1006,
			closeReason: '',
			error: null,
			timer: null,
		};
		this.#hotWebSockets.set(key, entry);
		entry.timer = setTimeout(
			() => {
				entry.timer = null;
				if (this.#hotWebSockets.get(key) === entry) {
					this.#hotWebSockets.delete(key);
				}
				if (!entry.closed) {
					entry.closed = true;
					try {
						entry.closeFn(1000, 'hot ws expired');
					} catch {
						// ignore
					}
				}
			},
			Math.max(1000, ttlMs),
		);

		void (async () => {
			try {
				await this.#transportUp;
				if (this.#closed || this.#hotWebSockets.get(key) !== entry) return;
				const reqHeaders: RawHeaders = [];
				if (resolvedOrigin && resolvedOrigin !== 'null') {
					reqHeaders.push(['origin', resolvedOrigin]);
				}
				if (this.config.userAgent) {
					reqHeaders.push(['user-agent', this.config.userAgent]);
				}
				const rawLang =
					typeof navigator !== 'undefined' && navigator.language
						? navigator.language
						: 'en-US';
				reqHeaders.push(['accept-language', rawLang]);
				const [sendFn, closeFn] = this.transport.connect(
					parsedWs,
					[],
					reqHeaders,
					(protocol, extensions = '') => {
						entry.open = true;
						entry.openProtocol = protocol;
						entry.openExtensions = extensions;
						if (entry.onopen) entry.onopen(protocol, extensions);
					},
					(data) => {
						if (entry.onmessage) {
							entry.onmessage(data);
						} else if (entry.buffered.length < 64) {
							entry.buffered.push(data);
						}
					},
					(code, reason) => {
						entry.closed = true;
						entry.closeCode = code;
						entry.closeReason = reason;
						if (entry.timer !== null) {
							clearTimeout(entry.timer);
							entry.timer = null;
						}
						if (this.#hotWebSockets.get(key) === entry) {
							this.#hotWebSockets.delete(key);
						}
						if (entry.onclose) entry.onclose(code, reason);
					},
					(message) => {
						entry.error = message;
						if (entry.onerror) entry.onerror(message);
					},
				);
				entry.sendFn = sendFn;
				entry.closeFn = closeFn;
				if (this.#closed || entry.closed) {
					try {
						closeFn(1000, 'closed before connect returned');
					} catch {
						// ignore
					}
				}
			} catch (err) {
				entry.error =
					err instanceof Error ? err.message : String(err ?? 'hot ws error');
				entry.closed = true;
				if (entry.timer !== null) {
					clearTimeout(entry.timer);
					entry.timer = null;
				}
				if (this.#hotWebSockets.get(key) === entry) {
					this.#hotWebSockets.delete(key);
				}
			}
		})();
	}
	/** Prefetches multiple pages in parallel with bounded concurrency (2 at a time). */
	prefetchShadowUrls(urls: readonly string[]): void {
		if (this.#closed || !urls.length) return;
		let idx = 0;
		const runNext = async () => {
			while (!this.#closed && idx < urls.length) {
				const url = urls[idx++];
				await this.prefetchShadowPage(url).catch(() => {});
			}
		};
		const lanes = Math.min(2, urls.length);
		for (let i = 0; i < lanes; i++) {
			void runNext();
		}
	}
	/**
	 * Pre-warms the controller's shared ShadowRoot `WorkerPool` with standby
	 * `vdomWorker` instances and starts compiling `lowerer.wasm`,
	 * `scopedCss.wasm`, and `vdomCore.wasm` in parallel so the first
	 * `createShadowFrame()` navigation skips cold-spawn and WASM compile cost.
	 *
	 * Returns the number of standby workers newly spawned.
	 */
	prewarmShadowPool(count = 1): number {
		void this.#openShadowDiskCache().catch(() => {});
		void prewarmVdomWasmModules(this.config.scope).catch(() => {});
		if (!this.#shadowPool) {
			const useRealWorker = typeof Worker === 'function';
			let workerUrl: string | undefined;
			if (useRealWorker) {
				const base = this.directory || this.config.scope;
				try {
					workerUrl =
						typeof location !== 'undefined'
							? new URL(
									assetFile(this.config.assets, 'vdomWorker'),
									new URL(base, location.href).href,
								).href
							: new URL(assetFile(this.config.assets, 'vdomWorker'), base).href;
				} catch {
					workerUrl = assetFile(this.config.assets, 'vdomWorker');
				}
			}
			this.#shadowPool = new WorkerPool({
				workerFactory:
					useRealWorker && workerUrl
						? () => new Worker(workerUrl) as never
						: undefined,
			});
		}
		return this.#shadowPool.prewarm(count);
	}
	/**
	 * Creates a ShadowRoot-first virtualized viewport (`renderMode: 'shadow'`)
	 * backed by this controller's shared `WorkerPool` and transport, with zero
	 * real `<iframe>` elements and binary `WireProtocol` worker messaging.
	 */
	createShadowFrame(
		container: HostElementLike = document.createElement(
			'div',
		) as unknown as HostElementLike,
		options: ShadowFrameOptions & {
			transparent?: boolean;
			transparentDomains?: string[];
			onRequest?: (info: RequestEvent) => void;
		} = {},
	): ShadowFrame {
		const workerUrl =
			options.workerUrl ??
			new URL(assetFile(this.config.assets, 'vdomWorker'), this.directory).href;
		if (!this.#shadowPool && !options.pool) {
			const useRealWorker = !options.inProcess && typeof Worker === 'function';
			this.#shadowPool = new WorkerPool({
				workerFactory: useRealWorker
					? () => new Worker(workerUrl) as never
					: undefined,
			});
		}
		if (!this.directOnly && this.isReady && !this.#codec) {
			void this.#warmCodec();
		}

		let isRemoteFrame = false;
		if (typeof options.remoteWorkerUrl === 'string') {
			const rwu = options.remoteWorkerUrl;
			for (let k = 0; k < rwu.length; k++) {
				const c = rwu.charCodeAt(k);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					continue;
				}
				isRemoteFrame = c >= 128 ? rwu.trim().length > 0 : true;
				break;
			}
		}
		let localFrameDisposed = false;
		if (isRemoteFrame) {
			if (
				this.directOnly &&
				this.#localShadowFrames === 0 &&
				this.#shadowBlockerWarmTimer !== null
			) {
				clearTimeout(this.#shadowBlockerWarmTimer);
				this.#shadowBlockerWarmTimer = null;
			}
		} else {
			this.#localShadowFrames += 1;
			if (this.directOnly && this.#adblock && !this.#remoteMode) {
				this.#scheduleShadowBlockerWarmup();
			}
		}
		let currentPageUrl = options.url ?? 'about:blank';
		let lastCommittedPageUrl = options.url ?? 'about:blank';
		let shadowRef: ShadowFrame | null = null;
		let cosmeticSeq = 0;
		const adSession = options.transparent
			? new AdSessionTracker(options.url)
			: null;
		let frameTransparentTransport: TransparentHttpTransport | null =
			options.transparent && this.#wispUrl
				? new TransparentHttpTransport(
						new RemoteTransport(this.shareTransport()),
						{
							wisp: this.#wispUrl,
							domains: options.transparentDomains ?? ['*'],
						},
					)
				: null;
		const activeFrameTransport = (): ProxyTransport =>
			adSession?.active && frameTransparentTransport
				? frameTransparentTransport
				: this.transport;
		const closeTransparentTransport = (): void => {
			adSession?.exit();
			if (frameTransparentTransport) {
				try {
					frameTransparentTransport.close();
				} catch {
					// Ignore close errors during cleanup.
				}
				frameTransparentTransport = null;
			}
		};

		let pendingCookieWrite: Promise<void> = Promise.resolve();
		const readJarCookies = async (
			url: string,
			includeHttpOnly: boolean,
		): Promise<string> => {
			if (!this.isReady && !this.directOnly) return '';
			await pendingCookieWrite;
			if (!url || url.indexOf(':') === -1) return '';
			let parsed: URL;
			try {
				parsed = new URL(url);
			} catch {
				return '';
			}
			if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
				return '';
			}
			try {
				if (includeHttpOnly) {
					return await this.cookies.get(parsed.href);
				}
				const result = await this.cookieCommand({
					op: 'get',
					url: parsed.href,
					includeHttpOnly: false,
				} as CookieCommand);
				return typeof result === 'string' ? result : '';
			} catch {
				return '';
			}
		};
		const readDocumentCookies = (url: string): Promise<string> =>
			readJarCookies(url, false);
		const readRequestCookies = (url: string): Promise<string> =>
			readJarCookies(url, true);
		const applyShadowSetCookies = async (
			entryUrl: string,
			setCookies: string[],
		): Promise<void> => {
			if (
				!setCookies.length ||
				(!this.isReady && !this.directOnly) ||
				!entryUrl ||
				entryUrl.indexOf(':') === -1
			)
				return;
			let parsedEntry: URL;
			try {
				parsedEntry = new URL(entryUrl);
			} catch {
				return;
			}
			if (
				parsedEntry.protocol !== 'http:' &&
				parsedEntry.protocol !== 'https:'
			) {
				return;
			}
			const write = this.cookies
				.set(parsedEntry.href, setCookies)
				.catch(() => {});
			pendingCookieWrite = pendingCookieWrite.then(() => write);
			await write;
		};

		const fetchHtml =
			options.fetchHtml ??
			(async (targetUrl: string, reqInit?: ShadowNavigateInit) => {
				if (!this.directOnly && this.isReady && !this.#codec) {
					await this.#warmCodec();
				}
				await pendingCookieWrite;
				if (adSession?.active) {
					if (reqInit?.userInitiated) {
						if (!adSession.checkUserNavigation(targetUrl)) {
							closeTransparentTransport();
						}
					} else {
						adSession.recordPageNavigation(targetUrl);
					}
				}
				const isChildFrame = Boolean(reqInit?.childFrame);
				const prevCommittedUrl = lastCommittedPageUrl;
				const referer =
					isChildFrame ||
					(!reqInit?.userInitiated && prevCommittedUrl !== 'about:blank')
						? prevCommittedUrl !== 'about:blank'
							? prevCommittedUrl
							: currentPageUrl !== 'about:blank'
								? currentPageUrl
								: undefined
						: undefined;
				const res = await this.#shadowFetch(targetUrl, {
					...reqInit,
					acceptDefault:
						'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
					referer,
					fetchDest: isChildFrame ? 'iframe' : 'document',
					fetchMode: 'navigate',
					fetchUser:
						!isChildFrame && (Boolean(reqInit?.userInitiated) || !referer),
					transport: activeFrameTransport(),
					onRequest: options.onRequest,
					onRedirect: (nextUrl) => {
						if (!isChildFrame) {
							currentPageUrl = nextUrl;
							adSession?.recordRedirect(nextUrl);
						}
					},
				});
				if (!isChildFrame) {
					currentPageUrl = res.finalUrl;
					lastCommittedPageUrl = res.finalUrl;
					if (res.finalUrl && res.finalUrl !== targetUrl) {
						options.onUrlChange?.(res.finalUrl, { replace: true });
					}
				}
				const cookies = await readDocumentCookies(res.finalUrl);
				return { html: res.text, url: res.finalUrl, cookies };
			});

		const fetchResource =
			options.fetchResource ??
			(async (resUrl: string, init?: VdomResourceRequestInit) => {
				await pendingCookieWrite;
				const acceptDefault =
					init?.kind === 'stylesheet' ? 'text/css,*/*;q=0.1' : '*/*';
				const fetchDest =
					init?.kind === 'stylesheet'
						? 'style'
						: init?.kind === 'script'
							? 'script'
							: 'empty';
				const sourceUrl =
					shadowRef?.url && shadowRef.url !== 'about:blank'
						? shadowRef.url
						: currentPageUrl !== 'about:blank'
							? currentPageUrl
							: '';
				let fetchUrl = resUrl;
				if (!isAdIsolation) {
					const decision = await this.#shadowBlockerDecide(
						resUrl,
						sourceUrl,
						fetchDest === 'style'
							? 'style'
							: fetchDest === 'script'
								? 'script'
								: '',
						init?.method,
					);
					if (decision?.block) {
						if (init?.kind === 'script' || init?.kind === 'stylesheet') {
							return '';
						}
						throw new Error('Blocked by content blocker');
					}
					if (decision?.resource) {
						return UTF8_DECODER.decode(decision.resource.body);
					}
					if (decision?.url) {
						fetchUrl = decision.url;
					}
				}
				const res = await this.#shadowFetch(fetchUrl, {
					method: init?.method,
					body: init?.body,
					headers: init?.headers,
					signal: (init as { signal?: AbortSignal } | undefined)?.signal,
					acceptDefault,
					referer:
						shadowRef?.url && shadowRef.url !== 'about:blank'
							? shadowRef.url
							: currentPageUrl !== 'about:blank'
								? currentPageUrl
								: undefined,
					fetchDest,
					fetchMode: fetchDest === 'empty' ? 'cors' : 'no-cors',
					transport: activeFrameTransport(),
					onRequest: options.onRequest,
					onRedirect: (nextUrl) => adSession?.recordRedirect(nextUrl),
				});
				if (
					(init?.kind === 'script' || init?.kind === 'stylesheet') &&
					res.status >= 400
				) {
					throw new Error(`HTTP ${res.status} fetching ${resUrl}`);
				}
				return res.text;
			});

		const fetchBinaryResource: WorkerBinaryFetchFn =
			options.fetchBinaryResource ??
			(async (resUrl, init) => {
				await pendingCookieWrite;
				const extInit = init as
					(typeof init & { dest?: string; mode?: string }) | undefined;
				const isImage = extInit?.dest === 'image';
				const sourceUrl =
					shadowRef?.url && shadowRef.url !== 'about:blank'
						? shadowRef.url
						: currentPageUrl !== 'about:blank'
							? currentPageUrl
							: '';
				let fetchUrl = resUrl;
				if (!isAdIsolation) {
					const decision = await this.#shadowBlockerDecide(
						resUrl,
						sourceUrl,
						isImage ? 'image' : '',
						init?.method,
					);
					if (decision?.block) {
						throw new Error('Blocked by content blocker');
					}
					if (decision?.resource) {
						return {
							status: 200,
							statusText: 'OK',
							url: resUrl,
							headers: { 'content-type': decision.resource.type },
							body: decision.resource.body,
						};
					}
					if (decision?.url) {
						fetchUrl = decision.url;
					}
				}
				return this.#shadowFetchRaw(fetchUrl, {
					method: init?.method,
					headers: init?.headers,
					body: init?.body,
					signal: init?.signal,
					stream: init?.stream,
					acceptDefault: isImage
						? 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
						: '*/*',
					referer:
						shadowRef?.url && shadowRef.url !== 'about:blank'
							? shadowRef.url
							: currentPageUrl !== 'about:blank'
								? currentPageUrl
								: undefined,
					fetchDest: isImage ? 'image' : 'empty',
					fetchMode: isImage ? (extInit?.mode ?? 'no-cors') : 'cors',
					transport: activeFrameTransport(),
					onRequest: options.onRequest,
					onRedirect: (nextUrl) => adSession?.recordRedirect(nextUrl),
				});
			});

		const connectWebSocket: ShadowWebSocketConnector =
			options.connectWebSocket ??
			((
				wsUrl,
				protocols,
				requestHeaders,
				onopen,
				onmessage,
				onclose,
				onerror,
			) => {
				let transportSend: ((data: WebSocketDataType) => void) | null = null;
				let transportClose: ((code: number, reason: string) => void) | null =
					null;
				const pendingSends: WebSocketDataType[] = [];
				let closedEarly = false;
				let closeCode = 1000;
				let closeReason = '';

				const toTransportData = (
					data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
				): WebSocketDataType => {
					if (typeof data === 'string' || data instanceof ArrayBuffer) {
						return data;
					}
					if (typeof Blob !== 'undefined' && data instanceof Blob) {
						return data;
					}
					if (ArrayBuffer.isView(data)) {
						if (
							data.buffer instanceof ArrayBuffer &&
							data.byteOffset === 0 &&
							data.byteLength === data.buffer.byteLength
						) {
							return data.buffer;
						}
						const copy = new Uint8Array(data.byteLength);
						copy.set(
							new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
						);
						return copy.buffer;
					}
					return String(data);
				};

				void (async () => {
					try {
						const wsTransport = activeFrameTransport();
						await this.#transportUp;
						if (wsTransport !== this.transport && !wsTransport.ready) {
							await wsTransport.init().catch(() => {});
						}
						await pendingCookieWrite;
						if (closedEarly) return;

						const sourceUrl =
							shadowRef?.url && shadowRef.url !== 'about:blank'
								? shadowRef.url
								: currentPageUrl !== 'about:blank'
									? currentPageUrl
									: '';
						if (
							!isAdIsolation &&
							this.#adblock &&
							this.#shadowShieldsAllow(sourceUrl)
						) {
							const blocker = this.#peekReadyShadowBlocker();
							if (blocker) {
								let blocked = false;
								try {
									let firstParty = false;
									if (sourceUrl && sourceUrl !== 'about:blank') {
										const wsHost = fastLowerHost(wsUrl);
										const srcHost = fastLowerHost(sourceUrl);
										firstParty =
											wsHost !== null && srcHost !== null && wsHost === srcHost;
									}
									blocked = await blocker.socket(
										wsUrl,
										sourceUrl || wsUrl,
										undefined,
										firstParty,
									);
								} catch {
									// Fail open on RPC error so normal sockets keep working.
									blocked = false;
								}
								if (closedEarly) return;
								if (blocked) {
									closedEarly = true;
									pendingSends.length = 0;
									onerror('Blocked by content blocker');
									onclose(1006, 'Blocked by content blocker');
									return;
								}
							}
						}

						const parsedWs = new URL(wsUrl);
						const httpUrl = new URL(parsedWs.href);
						httpUrl.protocol =
							parsedWs.protocol === 'wss:' ? 'https:' : 'http:';

						const reqHeaders: RawHeaders = [];
						let hasOrigin = false;
						let hasUserAgent = false;
						let hasCookie = false;
						let hasAcceptLanguage = false;
						for (const [k, v] of requestHeaders) {
							const lower = fastLowerHeaderName(k);
							if (lower === 'origin') hasOrigin = true;
							else if (lower === 'user-agent') hasUserAgent = true;
							else if (lower === 'cookie') hasCookie = true;
							else if (lower === 'accept-language') hasAcceptLanguage = true;
							reqHeaders.push([k, v]);
						}
						if (!hasOrigin) {
							let pageOrigin = '';
							const activePageUrl =
								shadowRef?.url && shadowRef.url !== 'about:blank'
									? shadowRef.url
									: currentPageUrl;
							try {
								if (
									activePageUrl &&
									activePageUrl !== 'about:blank' &&
									activePageUrl.indexOf(':') !== -1
								) {
									pageOrigin =
										fastCanonicalOrigin(activePageUrl) ??
										new URL(activePageUrl).origin;
								}
							} catch {
								// Fall back to target WebSocket origin below.
							}
							const resolvedOrigin =
								pageOrigin && pageOrigin !== 'null'
									? pageOrigin
									: httpUrl.origin;
							if (resolvedOrigin && resolvedOrigin !== 'null') {
								reqHeaders.push(['origin', resolvedOrigin]);
							}
						}
						if (!hasUserAgent && this.config.userAgent) {
							reqHeaders.push(['user-agent', this.config.userAgent]);
						}
						if (!hasAcceptLanguage) {
							reqHeaders.push(['accept-language', buildAcceptLanguage()]);
						}
						if (!hasCookie && this.isReady) {
							const cookieVal = await this.cookies
								.get(httpUrl.href)
								.catch(() => '');
							if (cookieVal) {
								reqHeaders.push(['cookie', cookieVal]);
							}
						}
						if (closedEarly) return;

						const forwardWsMessage = (
							data: string | ArrayBuffer | Blob | Uint8Array,
						): void => {
							if (data instanceof Uint8Array) {
								if (
									data.byteOffset === 0 &&
									data.byteLength === data.buffer.byteLength &&
									data.buffer instanceof ArrayBuffer
								) {
									onmessage(data.buffer);
									return;
								}
								const copy = new Uint8Array(data.byteLength);
								copy.set(data);
								onmessage(copy.buffer);
								return;
							}
							onmessage(data);
						};

						if (
							wsTransport === this.transport &&
							protocols.length === 0 &&
							!isAdIsolation
						) {
							const hot = this.#hotWebSockets.get(parsedWs.href);
							if (hot && !hot.closed && !hot.error) {
								this.#hotWebSockets.delete(parsedWs.href);
								if (hot.timer !== null) {
									clearTimeout(hot.timer);
									hot.timer = null;
								}
								transportSend = hot.sendFn;
								transportClose = hot.closeFn;
								if (closedEarly) {
									pendingSends.length = 0;
									transportClose(closeCode, closeReason);
									return;
								}
								let head = 0;
								while (head < pendingSends.length) {
									transportSend(pendingSends[head++]);
								}
								if (head >= pendingSends.length) {
									pendingSends.length = 0;
								} else if (head > 0) {
									pendingSends.splice(0, head);
								}
								hot.onopen = onopen;
								hot.onmessage = forwardWsMessage;
								hot.onclose = onclose;
								hot.onerror = onerror;
								if (hot.open) {
									queueMicrotask(() => {
										if (closedEarly) return;
										onopen(hot.openProtocol, hot.openExtensions);
										for (const m of hot.buffered) forwardWsMessage(m);
										hot.buffered.length = 0;
									});
								}
								return;
							}
						}

						const [sendFn, closeFn] = wsTransport.connect(
							parsedWs,
							protocols,
							reqHeaders,
							onopen,
							forwardWsMessage,
							onclose,
							onerror,
						);
						transportSend = sendFn;
						transportClose = closeFn;
						if (closedEarly) {
							pendingSends.length = 0;
							transportClose(closeCode, closeReason);
							return;
						}
						let head = 0;
						while (head < pendingSends.length) {
							transportSend(pendingSends[head++]);
						}
						if (head >= pendingSends.length) {
							pendingSends.length = 0;
						} else if (head > 0) {
							pendingSends.splice(0, head);
						}
					} catch (err) {
						if (!closedEarly) {
							const message =
								err instanceof Error
									? err.message
									: String(err ?? 'WebSocket error');
							onerror(message);
							onclose(1006, message);
						}
					}
				})();

				const send = (
					data: string | ArrayBuffer | ArrayBufferView | Uint8Array | Blob,
				): void => {
					if (closedEarly) return;
					const converted = toTransportData(data);
					if (transportSend) {
						transportSend(converted);
					} else {
						pendingSends.push(converted);
					}
				};

				const close = (code = 1000, reason = ''): void => {
					if (closedEarly) return;
					closedEarly = true;
					closeCode = code;
					closeReason = reason;
					pendingSends.length = 0;
					if (transportClose) {
						transportClose(code, reason);
					} else {
						onclose(code, reason);
					}
				};

				return [send, close];
			});

		const resolveUrl =
			options.resolveUrl ??
			((raw: string, base?: string): string => {
				const trimmed = raw.trim();
				if (!trimmed) return trimmed;
				if (trimmed.charCodeAt(0) === 35) return trimmed;
				const lc0 = trimmed.charCodeAt(0) | 32;
				if (
					lc0 === 100 ||
					lc0 === 98 ||
					lc0 === 109 ||
					lc0 === 116 ||
					lc0 === 106 ||
					lc0 === 118
				) {
					const lower = trimmed.toLowerCase();
					if (
						(lc0 === 100 && lower.startsWith('data:')) ||
						(lc0 === 98 && lower.startsWith('blob:')) ||
						(lc0 === 109 && lower.startsWith('mailto:')) ||
						(lc0 === 116 && lower.startsWith('tel:'))
					) {
						return trimmed;
					}
					if (
						(lc0 === 106 && lower.startsWith('javascript:')) ||
						(lc0 === 118 && lower.startsWith('vbscript:'))
					) {
						return '';
					}
				}
				let abs: string;
				try {
					abs = new URL(trimmed, base || currentPageUrl).href;
				} catch {
					return trimmed;
				}
				return abs;
			});

		const initOnAdSlot = this.#init.onAdSlot;
		const optionsOnAdSlot = options.onAdSlot;
		const classifySlotKind = (w: number, h: number): AdSlotKind => {
			if (w >= 728 && h > 160) return 'billboard';
			if (w >= 728 && h <= 160) return 'leaderboard';
			if (w >= 300 && w <= 420 && h >= 500) return 'half-page';
			if (w >= 336 && w < 728 && h >= 240) return 'large-rect';
			if (w >= 160 && w < 300 && h >= 400) return 'skyscraper';
			return 'medium-rect';
		};
		const onAdSlot =
			optionsOnAdSlot || initOnAdSlot
				? (rawSlot: unknown) => {
						if (!rawSlot || typeof rawSlot !== 'object') {
							return;
						}
						const rec = rawSlot as {
							nodeId?: number;
							selector?: string;
						};
						const nodeId = Number(rec.nodeId ?? -1);
						const slotId = `shadow-slot-${nodeId}`;
						const measured =
							shadowRef && nodeId > 0
								? shadowRef.viewport.measureNodeLayout(nodeId)
								: null;
						const width =
							measured && measured.width >= 120 ? measured.width : 300;
						const height =
							measured && measured.height >= 50 ? measured.height : 250;
						const kind = classifySlotKind(width, height);
						const handle: AdSlotHandle = {
							slotId,
							frameId: shadowRef?.tabId ?? '',
							url: currentPageUrl,
							kind,
							width,
							height,
							source: 'cosmetic',
							mount: () => {},
							ensureFrame: async () => null,
							ensureShadowHost: async (opts) => {
								if (!shadowRef || nodeId <= 0) return null;
								const overlay = shadowRef.viewport.mountHostOverlay(slotId, {
									replaceNodeId: nodeId,
									rect: {
										width: opts?.width ?? width,
										height: opts?.height ?? height,
									},
								});
								if (!overlay) return null;
								if (opts?.waitForReady) {
									overlay.element.style.setProperty(
										'opacity',
										'0',
										'important',
									);
									overlay.element.style.setProperty(
										'pointer-events',
										'none',
										'important',
									);
								}
								return overlay.element as unknown as HTMLElement;
							},
							reveal: () => {
								const overlay = shadowRef?.viewport.getHostOverlay(slotId);
								if (!overlay) return;
								overlay.element.style.setProperty('opacity', '1', 'important');
								overlay.element.style.setProperty(
									'pointer-events',
									'auto',
									'important',
								);
							},
							collapse: () => {
								shadowRef?.viewport.unmountHostOverlay(slotId);
								if (nodeId > 0) {
									shadowRef?.viewport.collapseNode(nodeId);
								}
							},
						};
						if (optionsOnAdSlot) {
							optionsOnAdSlot(handle);
						} else if (initOnAdSlot) {
							initOnAdSlot(handle, shadowRef as unknown as Frame);
						}
						this.dispatchEvent(new CustomEvent('adslot', { detail: handle }));
					}
				: undefined;

		const isAdIsolation =
			options.isolation === 'ad' ||
			options.dedicated === true ||
			options.transparent === true;
		const isolation: WorkerIsolationMode = isAdIsolation
			? 'ad'
			: (options.isolation ?? 'site');

		const openTcpStream =
			options.openTcpStream ??
			(async (host: string, port: number): Promise<MessagePort> => {
				await this.#transportUp;
				const st = new StreamTransport(this.shareTransport());
				return st.stream('tcp', host, port, false);
			});

		const detectedColorScheme =
			options.hostEnv?.colorScheme ??
			(typeof Element === 'function' &&
			container instanceof Element &&
			container.ownerDocument
				? frameColorScheme(container)
				: undefined);
		const configuredUserAgent =
			options.hostEnv?.userAgent ??
			(typeof this.config.userAgent === 'string' && this.config.userAgent
				? this.config.userAgent
				: undefined);
		let derivedIdentity: ReturnType<typeof userAgentIdentity> | undefined;
		if (configuredUserAgent && !options.hostEnv?.userAgentData) {
			try {
				derivedIdentity = userAgentIdentity(configuredUserAgent);
			} catch {
				derivedIdentity = undefined;
			}
		}

		let nextHostEnv = options.hostEnv;
		if (detectedColorScheme || configuredUserAgent) {
			const mergedEnv: NonNullable<typeof options.hostEnv> = options.hostEnv
				? { ...options.hostEnv }
				: {};
			if (detectedColorScheme) mergedEnv.colorScheme = detectedColorScheme;
			if (configuredUserAgent) mergedEnv.userAgent = configuredUserAgent;
			if (derivedIdentity) {
				mergedEnv.platform =
					options.hostEnv?.platform ?? derivedIdentity.platform;
				mergedEnv.userAgentData = {
					brands: derivedIdentity.brands,
					mobile: derivedIdentity.mobile,
					platform: derivedIdentity.uaPlatform,
					fullVersionList: derivedIdentity.fullVersionList,
					platformVersion: derivedIdentity.platformVersion,
					architecture: derivedIdentity.architecture,
					bitness: derivedIdentity.bitness,
					model: derivedIdentity.model,
					wow64: derivedIdentity.wow64,
				};
			}
			nextHostEnv = mergedEnv;
		}
		const shadowOpts: Parameters<typeof createShadowFrame>[1] = {
			...options,
			edgeBundle:
				options.edgeBundle === undefined
					? (() => {
							void this.#openShadowDiskCache();
							return {
								enabled: true,
								endpoint: '/_pb',
								readyState: this.#quickLoad,
								cacheManifest: this.#shadowCacheManifest,
								readyPromise: this.#shadowManifestReady ?? undefined,
								onSubresourceCached: (
									url,
									status,
									contentType,
									headers,
									body,
								) => {
									const headerMap: Record<string, string> = Object.create(null);
									let hasSetCookie = false;
									for (const [k, v] of headers) {
										const lower = fastLowerHeaderName(k);
										if (lower === 'set-cookie') hasSetCookie = true;
										headerMap[lower] = v;
									}
									if (contentType && !headerMap['content-type']) {
										headerMap['content-type'] = contentType;
									}
									const cc = String(
										headerMap['cache-control'] ?? '',
									).toLowerCase();
									if (
										hasSetCookie ||
										cc.includes('no-store') ||
										cc.includes('private') ||
										cc.includes('no-cache')
									) {
										return;
									}
									let ttlMs = 5 * 60_000;
									const parsedAge = parseMaxAge(cc);
									if (
										parsedAge !== null &&
										Number.isFinite(parsedAge) &&
										parsedAge <= 0
									) {
										return;
									}
									if (
										parsedAge !== null &&
										Number.isFinite(parsedAge) &&
										parsedAge > 0
									) {
										ttlMs = Math.min(parsedAge * 1000, 60 * 60_000);
									}
									const copied = new Uint8Array(body.byteLength);
									copied.set(body);
									this.#storeShadowMemCache(
										url,
										{
											status,
											statusText: 'OK',
											url,
											headers: headerMap,
											body: copied,
										},
										ttlMs,
									);
									void this.#openShadowDiskCache()
										.then((disk) => {
											if (!disk) return;
											const storeHeaders = new Headers(headerMap);
											storeHeaders.set(
												'x-stomp-expires',
												String(Date.now() + ttlMs),
											);
											return disk.put(
												url,
												new Response(
													status === 204 || status === 205 || status === 304
														? null
														: copied,
													{
														status,
														statusText: 'OK',
														headers: storeHeaders,
													},
												),
											);
										})
										.catch(() => {
											// ignore disk cache write errors
										});
								},
							};
						})()
					: options.edgeBundle instanceof EdgeBundleClient
						? options.edgeBundle
						: (() => {
								void this.#openShadowDiskCache();
								return {
									...options.edgeBundle,
									cacheManifest:
										options.edgeBundle.cacheManifest ??
										this.#shadowCacheManifest,
									readyPromise:
										options.edgeBundle.readyPromise ??
										this.#shadowManifestReady ??
										undefined,
									readyState: options.edgeBundle.readyState ?? this.#quickLoad,
								};
							})(),
			getRequestCookies: options.getRequestCookies ?? readRequestCookies,
			getDocumentCookies: options.getDocumentCookies ?? readDocumentCookies,
			onSetCookies: options.onSetCookies ?? applyShadowSetCookies,
			getInitialLocalStorage:
				options.getInitialLocalStorage ??
				((origin) => this.#readShadowLocalStorage(origin)),
			onLocalStorageChange: (origin, key, value) => {
				this.#writeShadowLocalStorage(origin, key, value);
				options.onLocalStorageChange?.(origin, key, value);
			},
			isolation,
			dedicated: isAdIsolation ? true : options.dedicated,
			pool: options.pool ?? this.#shadowPool ?? undefined,
			workerUrl,
			remoteWorkerUrl: options.remoteWorkerUrl,
			onExecutionMigrated: options.onExecutionMigrated,
			fetchHtml,
			fetchResource,
			fetchBinaryResource,
			connectWebSocket,
			openTcpStream,
			resolveUrl,
			getAdblockPage: isAdIsolation
				? undefined
				: async (pageUrl: string) => {
						if (
							!pageUrl ||
							pageUrl === 'about:blank' ||
							!this.#adblock ||
							!this.#shadowShieldsAllow(pageUrl)
						) {
							return null;
						}
						const blocker = this.#peekReadyShadowBlocker();
						if (!blocker) return {};
						try {
							return await blocker.cosmetic(pageUrl, (s) => s);
						} catch {
							return {};
						}
					},
			getAdblockClassIds: isAdIsolation
				? undefined
				: async (classes: string[], ids: string[], exceptions: string[]) => {
						if (!this.#adblock) return [];
						const blocker = this.#peekReadyShadowBlocker();
						if (!blocker) return [];
						try {
							return await blocker.classIds(classes, ids, exceptions);
						} catch {
							return [];
						}
					},
			onUrlChange: (nextUrl, meta) => {
				currentPageUrl = nextUrl;
				if (adSession?.active) {
					adSession.recordPageNavigation(nextUrl);
				}
				if (!isAdIsolation) {
					const seq = ++cosmeticSeq;
					const applyCosmeticCss = (css: string): void => {
						(
							shadowRef as { setCosmeticCss?: (css: string) => void } | null
						)?.setCosmeticCss?.(css);
					};
					if (
						nextUrl &&
						nextUrl !== 'about:blank' &&
						this.#adblock &&
						this.#shadowShieldsAllow(nextUrl)
					) {
						const blocker = this.#peekReadyShadowBlocker();
						const applyFromBlocker = (
							readyBlocker: NonNullable<typeof blocker>,
						): void => {
							void Promise.resolve(readyBlocker.cosmetic(nextUrl, (s) => s))
								.then((page) => {
									if (seq !== cosmeticSeq || currentPageUrl !== nextUrl) return;
									const rules: string[] = [];
									if (page?.hide?.length) {
										for (const sel of page.hide) {
											rules.push(`${sel}{display:none!important}`);
										}
									}
									if (page?.procedural?.length) {
										for (const raw of page.procedural) {
											try {
												const f = JSON.parse(raw) as {
													selector?: { type?: string; arg?: string }[];
													action?: { type?: string; arg?: string };
												};
												if (
													f &&
													typeof f === 'object' &&
													f.action?.type === 'style' &&
													f.action.arg &&
													Array.isArray(f.selector) &&
													f.selector.length === 1 &&
													f.selector[0]?.type === 'css-selector' &&
													f.selector[0].arg
												) {
													rules.push(`${f.selector[0].arg}{${f.action.arg}}`);
												}
											} catch {
												// Skip malformed procedural JSON entries.
											}
										}
									}
									let cosmeticCss = rules.length ? rules[0] : '';
									for (let i = 1; i < rules.length; i++) {
										cosmeticCss += '\n' + rules[i];
									}
									applyCosmeticCss(cosmeticCss);
									let pagePath = '';
									if (nextUrl && nextUrl.indexOf(':') !== -1) {
										try {
											const u = new URL(nextUrl);
											pagePath = u.pathname + u.search;
										} catch {
											// Invalid URL leaves pagePath empty for :matches-path().
										}
									}
									(
										shadowRef as {
											setCosmeticProcedural?: (
												filters: string[],
												path?: string,
											) => void;
										} | null
									)?.setCosmeticProcedural?.(page?.procedural ?? [], pagePath);
								})
								.catch(() => {
									if (seq !== cosmeticSeq || currentPageUrl !== nextUrl) return;
									applyCosmeticCss('');
								});
						};
						if (blocker) {
							applyFromBlocker(blocker);
						} else {
							const pending = this.#getShadowBlocker();
							if (pending) {
								const waitFn = (
									pending as {
										settled?: (
											build?: boolean,
											ms?: number,
										) => Promise<boolean>;
									}
								).settled;
								const waitPromise =
									typeof waitFn === 'function'
										? waitFn.call(pending, true, 10000)
										: Promise.resolve(pending.ready);
								void waitPromise
									.then((isReady) => {
										if (
											!isReady ||
											seq !== cosmeticSeq ||
											currentPageUrl !== nextUrl
										) {
											return;
										}
										applyFromBlocker(pending);
									})
									.catch(() => {});
							}
						}
					} else {
						applyCosmeticCss('');
					}
				}
				options.onUrlChange?.(nextUrl, meta);
			},
			onWillNavigate: (nextUrl, userInitiated) => {
				if (adSession?.active) {
					if (userInitiated) {
						if (!adSession.checkUserNavigation(nextUrl)) {
							closeTransparentTransport();
						}
					} else {
						adSession.recordPageNavigation(nextUrl);
					}
				}
				options.onWillNavigate?.(nextUrl, userInitiated);
			},
			onDispose: () => {
				if (!isRemoteFrame && !localFrameDisposed) {
					localFrameDisposed = true;
					this.#localShadowFrames = Math.max(0, this.#localShadowFrames - 1);
				}
				closeTransparentTransport();
				const idx = this.#shadowFrames.indexOf(shadow);
				if (idx !== -1) {
					this.#shadowFrames.splice(idx, 1);
				}
				options.onDispose?.();
			},
			onTitleChange: options.onTitleChange,
			onIconChange: options.onIconChange,
			onCookieChange: (cookie, rawCookie) => {
				options.onCookieChange?.(cookie, rawCookie);
				if (this.isReady && currentPageUrl !== 'about:blank') {
					const targetUrl = currentPageUrl;
					const writeScriptCookie = (
						setCookie: string | string[],
					): Promise<void> =>
						this.cookieCommand({
							op: 'set',
							url: targetUrl,
							setCookie,
							source: 'script',
						} as CookieCommand).then(
							() => {},
							() => {},
						);
					if (rawCookie && rawCookie.trim()) {
						pendingCookieWrite = pendingCookieWrite.then(() =>
							writeScriptCookie(rawCookie),
						);
					} else if (cookie) {
						const parts: string[] = [];
						const len = cookie.length;
						let start = 0;
						while (start < len) {
							let end = cookie.indexOf(';', start);
							if (end === -1) end = len;
							let lo = start;
							let hi = end;
							while (lo < hi && cookie.charCodeAt(lo) <= 32) lo++;
							while (hi > lo && cookie.charCodeAt(hi - 1) <= 32) hi--;
							if (lo < hi) parts.push(cookie.slice(lo, hi));
							start = end + 1;
						}
						if (parts.length > 0) {
							pendingCookieWrite = pendingCookieWrite.then(() =>
								writeScriptCookie(parts),
							);
						}
					}
				}
			},
			onAdSlot,
			onWebStoreApi: (area, call, args) =>
				this.#handleDirectWebStoreApi(area, call, args, shadowRef),
		};
		if (nextHostEnv) shadowOpts.hostEnv = nextHostEnv;
		const shadow = createShadowFrame(container, shadowOpts);
		shadowRef = shadow;
		this.#shadowFrames.push(shadow);
		if (typeof Element === 'function' && container instanceof Element) {
			this.#shadowContainers.set(shadow, container);
			this.#ensureShadowSchemeWatcher();
		}
		return shadow;
	}

	#syncShadowColorSchemes(): void {
		for (const sf of this.#shadowFrames) {
			const el = this.#shadowContainers.get(sf);
			if (!el || !el.ownerDocument) continue;
			sf.setMediaPreferences({ colorScheme: frameColorScheme(el) });
		}
	}

	#ensureShadowSchemeWatcher(): void {
		if (
			!this.#shadowSchemeObserver &&
			typeof MutationObserver === 'function' &&
			typeof document !== 'undefined' &&
			document.documentElement
		) {
			const observer = new MutationObserver(() => {
				this.#syncShadowColorSchemes();
			});
			observer.observe(document.documentElement, {
				attributes: true,
				attributeFilter: [
					'style',
					'class',
					'data-pm-page-scheme',
					'data-pm-theme',
				],
			});
			this.#shadowSchemeObserver = observer;
		}
		if (
			!this.#shadowSchemeMql &&
			typeof window !== 'undefined' &&
			typeof window.matchMedia === 'function'
		) {
			try {
				const mql = window.matchMedia('(prefers-color-scheme: dark)');
				const listener = () => {
					this.#syncShadowColorSchemes();
				};
				if (typeof mql.addEventListener === 'function') {
					mql.addEventListener('change', listener);
					this.#shadowSchemeMql = mql;
					this.#shadowSchemeListener = listener;
				}
			} catch {
				// Ignore matchMedia setup errors.
			}
		}
	}

	#loadShadowLocalStorage(): void {
		if (this.#shadowLocalStorageLoaded) return;
		this.#shadowLocalStorageLoaded = true;
		try {
			if (typeof localStorage === 'undefined') return;
			const raw = localStorage.getItem(storeName('shadow-local-storage'));
			if (!raw) return;
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			if (!parsed || typeof parsed !== 'object') return;
			for (const origin in parsed) {
				if (!Object.prototype.hasOwnProperty.call(parsed, origin)) continue;
				const entries = parsed[origin];
				if (!origin || !entries || typeof entries !== 'object') continue;
				const bucket = new Map<string, string>();
				const rec = entries as Record<string, unknown>;
				for (const k in rec) {
					if (!Object.prototype.hasOwnProperty.call(rec, k)) continue;
					const v = rec[k];
					if (typeof v === 'string') bucket.set(k, v);
				}
				if (bucket.size > 0) this.#shadowLocalStorage.set(origin, bucket);
			}
		} catch {
			// Ignore storage errors in private/restricted contexts.
		}
	}

	#saveShadowLocalStorage(): void {
		try {
			if (typeof localStorage === 'undefined') return;
			const payload: Record<string, Record<string, string>> = Object.create(
				null,
			);
			for (const [origin, bucket] of this.#shadowLocalStorage.entries()) {
				if (bucket.size === 0) continue;
				const obj: Record<string, string> = Object.create(null);
				for (const [k, v] of bucket.entries()) obj[k] = v;
				payload[origin] = obj;
			}
			localStorage.setItem(
				storeName('shadow-local-storage'),
				JSON.stringify(payload),
			);
		} catch {
			// Ignore quota or restricted storage errors; in-memory map remains live.
		}
	}

	#readShadowLocalStorage(origin: string): Record<string, string> | undefined {
		if (!origin || origin === 'null') return undefined;
		this.#loadShadowLocalStorage();
		const bucket = this.#shadowLocalStorage.get(origin);
		if (!bucket || bucket.size === 0) return undefined;
		const out: Record<string, string> = Object.create(null);
		for (const [k, v] of bucket.entries()) out[k] = v;
		return out;
	}

	#writeShadowLocalStorage(
		origin: string,
		key: string | null,
		value: string | null,
	): void {
		if (!origin || origin === 'null') return;
		this.#loadShadowLocalStorage();
		let bucket = this.#shadowLocalStorage.get(origin);
		if (key === null) {
			this.#shadowLocalStorage.delete(origin);
		} else if (value === null) {
			if (!bucket) return;
			bucket.delete(key);
			if (bucket.size === 0) this.#shadowLocalStorage.delete(origin);
		} else {
			if (!bucket) {
				bucket = new Map<string, string>();
				this.#shadowLocalStorage.set(origin, bucket);
			}
			bucket.set(key, value);
		}
		this.#saveShadowLocalStorage();
	}

	#forgetShadowLocalStorage(origin: string): void {
		let normOrigin = fastCanonicalOrigin(origin);
		if (normOrigin === null) {
			if (!origin || origin.indexOf(':') === -1) {
				normOrigin = origin;
			} else {
				try {
					normOrigin = new URL(origin).origin;
				} catch {
					// Keep raw origin string if not parseable.
					normOrigin = origin;
				}
			}
		}
		this.#loadShadowLocalStorage();
		if (this.#shadowLocalStorage.delete(normOrigin)) {
			this.#saveShadowLocalStorage();
		}
		for (const sf of this.#shadowFrames) {
			sf.writeOriginLocalStorage(null, null, normOrigin);
		}
	}

	#loadDirectExtensions(): void {
		if (this.#directExtensionsLoaded) return;
		this.#directExtensionsLoaded = true;
		try {
			if (typeof localStorage === 'undefined') return;
			const raw = localStorage.getItem(storeName('direct-extensions'));
			if (!raw) return;
			const parsed = JSON.parse(raw);
			if (!Array.isArray(parsed)) return;
			for (const item of parsed) {
				if (item && typeof item === 'object' && typeof item.id === 'string') {
					this.#directExtensions.set(item.id, item as ExtensionInfo);
				}
			}
		} catch {
			// Ignore storage errors in private/restricted contexts.
		}
	}

	#saveDirectExtensions(): void {
		try {
			if (typeof localStorage === 'undefined') return;
			const list = new Array<ExtensionInfo>(this.#directExtensions.size);
			let li = 0;
			for (const info of this.#directExtensions.values()) list[li++] = info;
			localStorage.setItem(
				storeName('direct-extensions'),
				JSON.stringify(list),
			);
		} catch {
			// Ignore storage errors in private/restricted contexts.
		}
	}

	#directManagementInfo(info: ExtensionInfo): Record<string, unknown> {
		const out: Record<string, unknown> = {
			description: info.description ?? '',
			enabled: info.enabled,
			homepageUrl:
				info.homepageUrl ??
				`https://chromewebstore.google.com/detail/${info.id}`,
			hostPermissions: info.hostPermissions ?? [],
			id: info.id,
			installType: 'normal',
			isApp: false,
			mayDisable: !info.policy,
			name: info.name,
			offlineEnabled: false,
			optionsUrl: info.optionsUrl ?? '',
			permissions: info.permissions ?? [],
			shortName: info.name,
			type: info.type === 'theme' ? 'theme' : 'extension',
			updateUrl: 'https://clients2.google.com/service/update2/crx',
			version: info.version ?? '1.0.0',
			versionName: info.version ?? '',
		};
		if (!info.enabled) {
			out.disabledReason = 'unknown';
			out.mayEnable = !info.policy;
		}
		if (info.iconUrl) out.icons = [{ size: 128, url: info.iconUrl }];
		return out;
	}

	#emitDirectWebStoreEvent(event: string, detail: unknown): void {
		for (const sf of this.#shadowFrames) {
			if (!sf.viewport.isDisposed) {
				sf.emitWebStoreEvent(event, detail);
			}
		}
	}

	async #downloadDirectCrx(id: string): Promise<Uint8Array> {
		const crxUrl =
			`https://clients2.google.com/service/update2/crx?response=redirect` +
			`&prodversion=130.0.0.0&acceptformat=crx2,crx3&x=id%3D${encodeURIComponent(id)}%26uc`;
		const resp = await this.#shadowFetchRaw(crxUrl, {
			method: 'GET',
			acceptDefault: '*/*',
		});
		if (resp.status < 200 || resp.status >= 400) {
			throw new Error(`Chrome Web Store download failed (${resp.status})`);
		}
		const bytes = resp.body;
		if (bytes.byteLength < 16) {
			throw new Error('Chrome Web Store returned an empty CRX package');
		}
		parseCrx(bytes);
		return bytes;
	}

	async #directExtensionCommand<T = unknown>(
		command: ExtensionCommand,
	): Promise<T> {
		this.#loadDirectExtensions();
		const op = (command as { op?: string }).op;
		if (op === 'list') {
			const list = new Array<ExtensionInfo>(this.#directExtensions.size);
			let li = 0;
			for (const info of this.#directExtensions.values()) list[li++] = info;
			return list as T;
		}
		if (op === 'get') {
			const id = String((command as { id?: string }).id ?? '');
			return (this.#directExtensions.get(id) ?? null) as T;
		}
		if (op === 'enable') {
			const { id, enabled } = command as { id: string; enabled: boolean };
			const existing = this.#directExtensions.get(id);
			if (!existing) throw new Error(`Extension ${id} not found`);
			const updated: ExtensionInfo = {
				...existing,
				enabled: Boolean(enabled),
				updatedAt: Date.now(),
			};
			this.#directExtensions.set(id, updated);
			this.#saveDirectExtensions();
			const change: ExtensionsChange = {
				type: updated.enabled ? 'enabled' : 'disabled',
				id,
			};
			this.extensions.changed(change);
			this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
			this.#emitDirectWebStoreEvent(
				updated.enabled ? 'onEnabled' : 'onDisabled',
				this.#directManagementInfo(updated),
			);
			return updated as T;
		}
		if (op === 'remove') {
			const id = String((command as { id?: string }).id ?? '');
			if (this.#directExtensions.delete(id)) {
				this.#saveDirectExtensions();
				const change: ExtensionsChange = { type: 'removed', id };
				this.extensions.changed(change);
				this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
				this.#emitDirectWebStoreEvent('onUninstalled', id);
			}
			return undefined as T;
		}
		if (op === 'pin') {
			const { id, pinned } = command as { id: string; pinned: boolean };
			const existing = this.#directExtensions.get(id);
			if (!existing) throw new Error(`Extension ${id} not found`);
			const updated: ExtensionInfo = {
				...existing,
				pinned: Boolean(pinned),
				pinOrder: pinned ? this.#directExtensions.size : null,
			};
			this.#directExtensions.set(id, updated);
			this.#saveDirectExtensions();
			const change: ExtensionsChange = { type: 'settings', id };
			this.extensions.changed(change);
			this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
			return updated as T;
		}
		if (op === 'install') {
			const webStore = (command as { webStore?: string }).webStore;
			if (typeof webStore === 'string' && webStore) {
				const idMatch = webStore.match(/([a-p]{32})/i);
				const id = idMatch ? idMatch[1].toLowerCase() : '';
				if (!isExtensionId(id)) {
					throw new Error('Invalid Chrome Web Store extension id');
				}
				const bytes = await this.#downloadDirectCrx(id);
				const now = Date.now();
				const info: ExtensionInfo = {
					id,
					type: 'extension',
					name: id,
					shortName: id,
					version: '1.0.0',
					description: '',
					manifestVersion: 3,
					enabled: true,
					policy: false,
					installedAt: now,
					updatedAt: now,
					source: 'webstore',
					webStoreId: id,
					iconUrl: null,
					optionsUrl: null,
					hasAction: false,
					permissions: [],
					hostPermissions: [],
					permissionWarnings: [],
					contentScripts: 0,
					background: 'none',
					manifest: { name: id, version: '1.0.0', manifest_version: 3 },
					warnings: [],
					pinned: false,
					pinOrder: null,
					actionIcons: {},
					siteAccess: { withheld: false, sites: [] },
					requestedHosts: [],
					allHostsRequested: false,
					homepageUrl: `https://chromewebstore.google.com/detail/${id}`,
					webStoreUrl: `https://chromewebstore.google.com/detail/${id}`,
					size: bytes.byteLength,
					path: null,
					collectErrors: false,
					errorCount: 0,
				};
				this.#directExtensions.set(id, info);
				this.#saveDirectExtensions();
				const change: ExtensionsChange = { type: 'installed', id };
				this.extensions.changed(change);
				this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
				this.#emitDirectWebStoreEvent(
					'onInstalled',
					this.#directManagementInfo(info),
				);
				return info as T;
			}
		}
		return undefined as T;
	}

	async #handleDirectWebStoreApi(
		area: 'webstorePrivate' | 'management',
		call: string,
		args: unknown[],
		shadow: ShadowFrame | null,
	): Promise<{ value?: unknown; error?: string; result?: unknown }> {
		this.#loadDirectExtensions();
		if (area === 'webstorePrivate') {
			switch (call) {
				case 'getExtensionStatus': {
					const id = String(args[0] ?? '').toLowerCase();
					const existing = this.#directExtensions.get(id);
					if (!existing) return { value: 'installable' };
					return { value: existing.enabled ? 'enabled' : 'disabled' };
				}
				case 'getBrowserLogin':
					return { value: { login: '' } };
				case 'getStoreLogin':
					return { value: '' };
				case 'setStoreLogin':
				case 'enableAppLauncher':
				case 'logEnterprisePromoShown':
				case 'onEnterprisePromoClick':
					return { value: undefined };
				case 'getFullChromeVersion':
					return { value: { version_number: '130.0.0.0' } };
				case 'getIsLauncherEnabled':
				case 'isInIncognitoMode':
				case 'isPendingCustodianApproval':
					return { value: false };
				case 'getMV2DeprecationStatus':
					return { value: 'inactive' };
				case 'getWebGLStatus':
					return { value: 'webgl_allowed' };
				case 'getReferrerChain':
					return { value: '' };
				case 'shouldShowEnterprisePromotionBanner':
					return { value: 'PROMOTION_TYPE_UNSPECIFIED' };
				case 'beginInstallWithManifest3': {
					const details = (args[0] ?? {}) as Record<string, unknown>;
					const id = String(details.id ?? '').toLowerCase();
					if (!isExtensionId(id)) {
						return { error: 'Invalid id', result: 'invalid_id' };
					}
					if (this.#directExtensions.has(id)) {
						return {
							error: 'This item is already installed',
							result: 'already_installed',
						};
					}
					let parsedManifest: Record<string, unknown> = {};
					if (typeof details.manifest === 'string' && details.manifest.trim()) {
						try {
							const parsed = JSON.parse(details.manifest);
							if (parsed && typeof parsed === 'object') {
								parsedManifest = parsed as Record<string, unknown>;
							}
						} catch {
							return { error: 'Invalid manifest', result: 'manifest_error' };
						}
					}
					const name =
						(typeof details.localizedName === 'string' &&
							details.localizedName.trim()) ||
						(typeof parsedManifest.name === 'string' &&
							parsedManifest.name.trim()) ||
						id;
					const version =
						typeof parsedManifest.version === 'string'
							? parsedManifest.version
							: '1.0.0';
					const description =
						typeof parsedManifest.description === 'string'
							? parsedManifest.description
							: '';
					const iconUrl =
						typeof details.iconUrl === 'string' && details.iconUrl.trim()
							? details.iconUrl.trim()
							: null;
					const isTheme = Boolean(parsedManifest.theme);
					const perms = Array.isArray(parsedManifest.permissions)
						? parsedManifest.permissions.filter(
								(p): p is string => typeof p === 'string',
							)
						: [];
					const hostPerms = Array.isArray(parsedManifest.host_permissions)
						? parsedManifest.host_permissions.filter(
								(p): p is string => typeof p === 'string',
							)
						: [];
					const warnings = permissionMessages(parsedManifest, (host) => host);
					const answer = await this.extensions.prompt(
						{
							kind: isTheme ? 'theme' : 'install',
							id,
							name,
							iconUrl,
							permissions: warnings,
							url: shadow?.url ?? 'https://chromewebstore.google.com/',
							client: shadow?.tabId ?? '',
						},
						shadow,
					);
					if (answer !== 'accept') {
						return {
							error: 'User cancelled install',
							result: 'user_cancelled',
						};
					}
					this.#pendingDirectInstalls.set(id, {
						id,
						name,
						version,
						description,
						iconUrl,
						permissions: perms,
						hostPermissions: hostPerms,
						manifest: {
							...(parsedManifest as Partial<Manifest>),
							name,
							version,
							manifest_version: Number(parsedManifest.manifest_version) || 3,
						},
						isTheme,
					});
					return { value: '' };
				}
				case 'completeInstall':
				case 'install': {
					const expectedId = String(args[0] ?? '').toLowerCase();
					const pending = this.#pendingDirectInstalls.get(expectedId);
					if (!pending) {
						return {
							error: `${expectedId} does not match a previous call to beginInstallWithManifest3`,
							result: 'invalid_id',
						};
					}
					this.#pendingDirectInstalls.delete(expectedId);
					let crxSize: number;
					try {
						const bytes = await this.#downloadDirectCrx(expectedId);
						crxSize = bytes.byteLength;
					} catch (err) {
						return {
							error:
								err instanceof Error
									? err.message
									: 'Failed to download extension package',
							result: 'install_error',
						};
					}
					const now = Date.now();
					const info: ExtensionInfo = {
						id: pending.id,
						type: pending.isTheme ? 'theme' : 'extension',
						name: pending.name,
						shortName: pending.name,
						version: pending.version,
						description: pending.description,
						manifestVersion: pending.manifest.manifest_version ?? 3,
						enabled: true,
						policy: false,
						installedAt: now,
						updatedAt: now,
						source: 'webstore',
						webStoreId: pending.id,
						iconUrl: pending.iconUrl,
						optionsUrl: null,
						hasAction: Boolean(
							(pending.manifest as Record<string, unknown>).action ||
							(pending.manifest as Record<string, unknown>).browser_action,
						),
						permissions: pending.permissions,
						hostPermissions: pending.hostPermissions,
						permissionWarnings: permissionMessages(
							pending.manifest as unknown as Record<string, unknown>,
							(host) => host,
						),
						contentScripts: Array.isArray(pending.manifest.content_scripts)
							? pending.manifest.content_scripts.length
							: 0,
						background: 'none',
						manifest: pending.manifest,
						warnings: [],
						pinned: false,
						pinOrder: null,
						actionIcons: pending.iconUrl ? { '32': pending.iconUrl } : {},
						siteAccess: { withheld: false, sites: [] },
						requestedHosts: pending.hostPermissions,
						allHostsRequested: pending.hostPermissions.some(
							(h) => h === '<all_urls>' || h.includes('*://*/*'),
						),
						homepageUrl: `https://chromewebstore.google.com/detail/${pending.id}`,
						webStoreUrl: `https://chromewebstore.google.com/detail/${pending.id}`,
						size: crxSize,
						path: null,
						collectErrors: false,
						errorCount: 0,
					};
					this.#directExtensions.set(info.id, info);
					this.#saveDirectExtensions();
					const change: ExtensionsChange = { type: 'installed', id: info.id };
					this.extensions.changed(change);
					this.dispatchEvent(new CustomEvent('extensions', { detail: change }));
					this.#emitDirectWebStoreEvent(
						'onInstalled',
						this.#directManagementInfo(info),
					);
					return { value: undefined };
				}
				default:
					return { value: undefined };
			}
		}

		// chrome.management
		switch (call) {
			case 'getAll': {
				const enabled: unknown[] = [];
				const disabled: unknown[] = [];
				for (const item of this.#directExtensions.values()) {
					const info = this.#directManagementInfo(item);
					if (item.enabled) enabled.push(info);
					else disabled.push(info);
				}
				for (let i = 0; i < disabled.length; i++) enabled.push(disabled[i]);
				return { value: enabled };
			}
			case 'get': {
				const id = String(args[0] ?? '').toLowerCase();
				const found = this.#directExtensions.get(id);
				if (!found) return { error: `Failed to find extension with id ${id}.` };
				return { value: this.#directManagementInfo(found) };
			}
			case 'getPermissionWarningsById': {
				const id = String(args[0] ?? '').toLowerCase();
				const found = this.#directExtensions.get(id);
				if (!found) return { error: `Failed to find extension with id ${id}.` };
				const warnings = permissionMessages(
					found.manifest as unknown as Record<string, unknown>,
					(host) => host,
				).map((m) => m.message);
				return { value: warnings };
			}
			case 'setEnabled': {
				const id = String(args[0] ?? '').toLowerCase();
				const enabled = Boolean(args[1]);
				const found = this.#directExtensions.get(id);
				if (!found) return { error: `Failed to find extension with id ${id}.` };
				await this.#directExtensionCommand({ op: 'enable', id, enabled });
				return { value: undefined };
			}
			case 'uninstall': {
				const id = String(args[0] ?? '').toLowerCase();
				const opts = (args[1] ?? {}) as { showConfirmDialog?: boolean };
				const found = this.#directExtensions.get(id);
				if (!found) return { error: `Failed to find extension with id ${id}.` };
				if (opts.showConfirmDialog) {
					const answer = await this.extensions.prompt(
						{
							kind: 'uninstall',
							id,
							name: found.name,
							iconUrl: found.iconUrl,
							permissions: [],
							url: shadow?.url ?? 'https://chromewebstore.google.com/',
							client: shadow?.tabId ?? '',
						},
						shadow,
					);
					if (answer !== 'accept') {
						return { error: 'User cancelled uninstall' };
					}
				}
				await this.#directExtensionCommand({ op: 'remove', id });
				return { value: undefined };
			}
			default:
				return { error: `management.${call} is not a call.` };
		}
	}
	/** Alias for `createShadowFrame()` using the controller's default ShadowRoot renderer. */
	createViewport(
		container?: HostElementLike,
		options?: ShadowFrameOptions,
	): ShadowFrame {
		return this.createShadowFrame(container, options);
	}
	/** @internal measure the frames' geometry now (a frame about to navigate); settles once it was kept */
	measureGeometry(): Promise<void> {
		return this.#geometry.update();
	}
	/**
	 * @internal keep the host's geometry (./geometry.ts) on this window and
	 * tell every slot's agent: this page's own frames', or (an isolated
	 * RemoteController's controller frame) the host's page's
	 */
	shareGeometry(geometry: HostGeometry): Promise<void> {
		shareGeometry(window, geometry);
		if (this.#apart)
			void this.#apart.then((agent) => agent?.geometry(geometry));
		return this.#sites?.geometry() ?? Promise.resolve();
	}
}

/**
 * how long after the host page was reloaded a slot's agent that starts still
 * tells its worker (the worker's RESTORE_WINDOW_MS, src/server/rewrites.ts)
 */
const HOST_RESTORE_MS = 10_000;
/** how often `connected` looks for an insertion no mutation of the document's shows */
const CONNECTED_POLL_MS = 100;
/** how long `connected` waits for the element at most */
const CONNECTED_LIMIT_MS = 10_000;
/** what each element `connected` waits for resolves: kept as long as the element is */
const awaitingConnection = new WeakMap<Element, () => void>();

/**
 * Resolves once `element` is in the document, or once it has not been put
 * there for CONNECTED_LIMIT_MS. A mutation of the document's says so at once;
 * an insertion into a shadow tree is no mutation of the document's own, so a
 * timer looks as well. Neither holds the element (watchConnection): what
 * resolves the promise is kept by the element itself, so a frame dropped
 * before it is inserted takes its waiting with it.
 */
function connected(element: Element): Promise<void> {
	if (element.isConnected) return Promise.resolve();
	const waiting = new Promise<void>((resolve) =>
		awaitingConnection.set(element, resolve),
	);
	watchConnection(new WeakRef(element));
	return waiting;
}

/**
 * The observer and the timer of `connected`, made apart from it so that
 * nothing they close over reaches the element but the WeakRef: they stop once
 * it is in the document, past the limit, or collected
 */
function watchConnection(target: WeakRef<Element>) {
	const until = performance.now() + CONNECTED_LIMIT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		observer.disconnect();
		clearTimeout(timer);
	};
	const check = (polled: boolean) => {
		const element = target.deref();
		if (!element) return stop();
		if (element.isConnected || performance.now() >= until) {
			stop();
			const resolve = awaitingConnection.get(element);
			awaitingConnection.delete(element);
			return resolve?.();
		}
		if (polled) timer = setTimeout(() => check(true), CONNECTED_POLL_MS);
	};
	const observer = new MutationObserver(() => check(false));
	observer.observe(document, { childList: true, subtree: true });
	timer = setTimeout(() => check(true), CONNECTED_POLL_MS);
}

/** one run of a frame's history under a site pool (Frame #runs) */
interface SiteRun {
	/** names it to the agent of its origin, which keeps its states */
	id: number;
	origin: string;
	/** the last URL the frame reported from it */
	url: string;
	state: RunState;
	/** its agent answered for it */
	known: boolean;
	/** siteClock when it began */
	at: number;
	/** the frame's entries in it, as its documents reported them (HISTORY_RUN) */
	count: number;
	/** where in them the frame was last */
	index: number;
}

/**
 * The site pool: how many of the frame's entries are in other runs than
 * the one at `at` (the documents' `historyAcross`). The browser lists a
 * document the entries of its own origin around it, so a run of the same
 * origin with nothing but emptied runs between (a replace) is in that list
 * already
 */
export function entriesAcross(
	runs: readonly { origin: string; count: number }[],
	at: number,
): number {
	return entriesBeside(runs, at, -1) + entriesBeside(runs, at, 1);
}
/** entriesAcross on one side of the run at `at`: before it (`step` -1) or after it (1) */
function entriesBeside(
	runs: readonly { origin: string; count: number }[],
	at: number,
	step: number,
): number {
	const current = runs[at];
	if (!current) return 0;
	let across = 0;
	let joined = true;
	for (let i = at + step; i >= 0 && i < runs.length; i += step) {
		const run = runs[i];
		if (joined && run.count === 0) continue;
		if (joined && run.origin === current.origin) continue;
		joined = false;
		across += run.count;
	}
	return across;
}
/**
 * What every agent is told of a frame's runs, for the next document of the
 * frame (history.ts RunsExpectation), null while it has none
 */
export function runsExpectation(
	runs: readonly { origin: string; count: number; index: number }[],
	at: number,
): RunsExpectation | null {
	const current = runs[at];
	return current
		? {
				kind: 'expect',
				origin: current.origin,
				before: entriesBeside(runs, at, -1),
				index: current.index,
				count: current.count,
				after: entriesBeside(runs, at, 1),
			}
		: null;
}
/** a run's entries after the frame left it for a new one at `index` (a replace took that entry with it) */
export function prunedRun(
	run: { count: number; index: number },
	replaced: boolean,
) {
	run.count = Math.max(0, run.index + (replaced ? 0 : 1));
	run.index = Math.min(run.index, Math.max(0, run.count - 1));
}
/** a run's state before its agent answered: one state, not passed over */
const FRESH: RunState = {
	index: 0,
	skips: [false],
	exact: true,
	touched: 0,
	undecided: false,
};
let runIds = 0;
/** the site pool's clock of changes to the joint session history, across the host's frames */
let siteClock = 0;
/** how long a report waits for the agent of its slot before it is told anyway */
const SITE_ANSWER_MS = 300;
/** when an undecided activation is asked about again (history.ts ACTIVATION_GRACE, and a little) */
const SITE_RECHECK_MS = 450;

/**
 * A proxied frame. Dispatches `navigate` (CustomEvent, `detail` is a
 * NavigateInfo) whenever the page reports a new URL, title or history state.
 */
export class Frame extends EventTarget {
	/** the last report from the page, if any */
	lastNavigate: NavigateInfo | null = null;
	/**
	 * The site pool: the frame's history as runs, each a stretch of it shown
	 * from one slot (a slot's origin, or this page's for a site shown without
	 * the pool), in order. The browser lists a document the entries of its
	 * own origin only, so a run's states (every step of the frame and of the
	 * frames in its page, and which of them Chrome's Back passes over) are
	 * kept by the agent of its slot, which is of that origin
	 * (src/controller/history.ts answerRun), told of every report of the
	 * frame's documents; this page composes them. A step within a run is
	 * the agent's; a step to another run is the browser's own traversal of
	 * the joint session history, by the number of steps between, from the
	 * frame's document (the agent of its slot calls it).
	 */
	#runs: SiteRun[] = [];
	#at = -1;
	/** the step across runs under way: the run the next report from its origin is from */
	#stepping: number | null = null;
	/** the frame's next document is the host's (go): the run it leaves is not the page's navigation */
	#hostNavigation = false;
	/** how many times the frame was stopped (stop): a navigation of go(), reload() or a step not sent before is not sent */
	#stops = 0;
	/** the route go() or a step sent the frame to, until the frame's next load or stop */
	#sent: string | null = null;
	/** siteClock when this frame last changed the joint session history */
	#touched = 0;
	/** reports and what they tell the agents, in order */
	#queue: Promise<unknown> = Promise.resolve();
	/** a run closed for the next one, until its agent decided on its last document */
	#leaving: Promise<unknown> = Promise.resolve();
	/** an undecided activation is asked about again (RunState.undecided) */
	#recheck = false;
	/** what the page said of its own slot's run of the history (while its agent does not answer) */
	#own = { back: false, forward: false };
	/** the site pool: the element's allow attribute as the host wrote it, and as slotAllow last made it */
	#hostAllow: string | null = null;
	#slotAllow: string | null = null;
	/**
	 * The site pool: the frame is about to show a slot's document, another
	 * origin than this page's to the browser: what the host's allow
	 * attribute lets a frame of this page's origin have, the slots get too
	 * (slotAllow), as a proxied top has it without a pool
	 */
	#allowSlots() {
		const slots = this.controller.siteOrigins;
		if (!slots.length) return;
		const current = this.element.getAttribute('allow');
		if (current !== this.#slotAllow) this.#hostAllow = current;
		let features: string[] = [];
		try {
			features = (
				document as Document & {
					featurePolicy?: { allowedFeatures(): string[] };
				}
			).featurePolicy!.allowedFeatures();
		} catch (error) {
			// no featurePolicy (not Chrome): what the host's attribute names
		}
		const value = slotAllow(this.#hostAllow, slots, location.origin, features);
		this.#slotAllow = value;
		if (value !== current) this.element.setAttribute('allow', value);
	}
	constructor(
		public controller: StompController,
		public element: HTMLIFrameElement,
		sandbox: string | null = DEFAULT_SANDBOX,
	) {
		super();
		if (sandbox !== null) {
			element.setAttribute('sandbox', sandbox);
			const focus = allowWithFocus(element.getAttribute('allow'));
			if (focus !== null) element.setAttribute('allow', focus);
		}
		// the site pool in a cross-origin isolated page: the frame's documents
		// are of the slots' origins, which the `cross-origin-isolated`
		// permission reaches only when the frame names them (the default
		// allowlist is this page's origin), so they may be isolated as one of
		// this origin is (the service worker serves every document that is
		// not isolated natively without the permission, src/isolation.ts).
		// Added to what the host allows the frame already
		const slots = controller.siteOrigins;
		if (slots.length && globalThis.crossOriginIsolated === true) {
			const allow = element.getAttribute('allow')?.trim() ?? '';
			if (
				allow.length < 21 ||
				allow.indexOf('cross-origin-isolated') === -1 ||
				!COI_RE.test(allow)
			) {
				let nextAllow = `${allow}${allow && !allow.endsWith(';') ? '; ' : allow ? ' ' : ''}cross-origin-isolated 'self'`;
				for (let i = 0; i < slots.length; i++) nextAllow += ' ' + slots[i];
				element.setAttribute('allow', nextAllow);
			}
		}
		this.#tellActivation(element);
	}
	/**
	 * a document of the frame tells of its first user activation here, at
	 * once (the message it would post can come too late)
	 */
	#tellActivation(element: HTMLIFrameElement) {
		Reflect.defineProperty(element, ACTIVATED, {
			value: (token: unknown) =>
				this.controller.siteMode
					? this.siteActivated(String(token), false)
					: noteActivation(this.historyWindow(), String(token)),
			configurable: true,
		});
	}
	/**
	 * @internal just call stomp (./justCallStomp.ts): the frame's tab of
	 * blank frames, once called; its steps are the frame's
	 */
	called: CalledFrame | null = null;
	/** @internal just call stomp on the site pool: the element is about to show a slot's call page (#allowSlots) */
	allowSlots() {
		this.#allowSlots();
	}
	/** @internal just call stomp: a fresh element has the old one's place, and is the frame's from now on */
	adopt(element: HTMLIFrameElement) {
		this.element = element;
		this.#tellActivation(element);
		this.controller.watchGeometry(element);
	}
	/**
	 * @internal the site pool: a top document of the frame reported, from
	 * `origin`, navigated to as `type` says (NAVIGATION_TYPE), where its
	 * slot's stretch of the history has it (`entries`, HISTORY_RUN);
	 * `deliver` reports it once the agent of that origin took it
	 */
	siteReport(
		origin: string,
		info: NavigateInfo,
		type: string | null,
		deliver: () => void,
		entries: [number, number] | null = null,
	) {
		this.#own = {
			back: info.canGoBack === true,
			forward: info.canGoForward === true,
		};
		this.#enqueue(async () => {
			const { run, previous } = this.#place(origin, info, type);
			if (entries) [run.index, run.count] = entries;
			if (previous) prunedRun(previous, type === 'replace');
			if (previous) {
				// the run the frame left for a new one: the entries after its
				// state are gone, and a document that sent the frame on by
				// itself is passed over without a history activation; one
				// that replaced itself took its entry with it (and the run,
				// when that was the run's first)
				const replaced = type === 'replace';
				const decide = !this.#hostNavigation && !replaced;
				this.#leaving = this.#ask(previous, {
					kind: 'leave',
					decide,
					replaced,
				}).then((answer) => {
					const index = this.#runs.indexOf(previous);
					if (replaced && answer && !answer.done && index !== -1) {
						this.#runs.splice(index, 1);
						if (this.#at > index) this.#at--;
						// the runs either side of it are of one origin now, one
						// stretch of entries to the browser: the later one's
						// agent took the earlier one's entries as its first
						// document's (its first look lists them)
						const before = this.#runs[index - 1];
						if (before && before.origin === this.#runs[index]?.origin) {
							this.#runs.splice(index - 1, 1);
							if (this.#at >= index) this.#at--;
						}
					}
					this.#expect();
					this.#changed();
				});
			}
			if (previous || run.state === FRESH) this.#hostNavigation = false;
			this.#expect();
			try {
				// (and how many of the frame's entries are in other runs: its
				// document's history.length counts them)
				await this.#ask(run, {
					kind: 'sync',
					across: entriesAcross(this.#runs, this.#runs.indexOf(run)),
				});
			} finally {
				// (told whatever the agent said: a late answer tells the
				// buttons again)
				deliver();
			}
		});
	}
	/** what every agent was last told of the frame's runs (#expect) */
	#expected = '';
	/**
	 * Tell every agent (and this realm, for a site shown without the pool)
	 * where the frame is in its runs: the frame's next document, of any of
	 * their origins, counts the other slots' entries from its first script
	 * (history.ts expectRuns)
	 */
	#expect() {
		const op = runsExpectation(this.#runs, this.#at);
		if (!op) return;
		const key = JSON.stringify(op);
		if (key === this.#expected) return;
		this.#expected = key;
		const index = this.#index();
		const win = window[index] as Window | undefined;
		if (!win) return;
		answerRun(win, 0, op, helperNames(this.controller.config).client).catch(
			() => {},
		);
		this.controller.siteTell(index, op);
	}
	/** which run a report from `origin` is of: a step under way, the current run, the one before or after it (the page's own step past its run), else a new one after the current */
	#place(
		origin: string,
		info: NavigateInfo,
		type: string | null,
	): { run: SiteRun; previous: SiteRun | null } {
		const runs = this.#runs;
		const current = runs[this.#at];
		const step = this.#stepping;
		// a run whose slot is left out since is shown from this page's
		// origin: a report from here of a step to it is that run's, which
		// this realm answers from now on (its agent and its states are gone)
		const of = (run: SiteRun | undefined): run is SiteRun => {
			if (!run) return false;
			if (run.origin === origin) return true;
			if (origin !== location.origin) return false;
			run.origin = origin;
			run.state = FRESH;
			run.known = false;
			return true;
		};
		if (step !== null && of(runs[step])) {
			this.#stepping = null;
			this.#at = step;
			runs[step].url = info.url;
			return { run: runs[step], previous: null };
		}
		// (a step to another origin stays under way through a late report of
		// the document it leaves)
		if (current?.origin === origin) {
			current.url = info.url;
			return { run: current, previous: null };
		}
		this.#stepping = null;
		// (a traversal is one, whatever URL the run had last)
		for (const offset of [-1, 1]) {
			const run = runs[this.#at + offset];
			if (
				(run?.origin === origin ||
					(origin === location.origin && run?.url === info.url)) &&
				(run.url === info.url || type === 'traverse') &&
				of(run)
			) {
				this.#at += offset;
				run.url = info.url;
				return { run, previous: null };
			}
		}
		runs.splice(this.#at + 1);
		const run: SiteRun = {
			id: ++runIds,
			origin,
			url: info.url,
			state: FRESH,
			known: false,
			at: ++siteClock,
			count: 1,
			index: 0,
		};
		this.#touched = run.at;
		runs.push(run);
		this.#at = runs.length - 1;
		return { run, previous: current ?? null };
	}
	#enqueue(task: () => Promise<unknown>) {
		this.#queue = this.#queue.then(task).catch(() => {});
	}
	/** ask the agent of the run's origin; `wait`: give up after SITE_ANSWER_MS (a step waits for its commit) */
	async #ask(
		run: SiteRun,
		op: SiteHistoryOp,
		wait = true,
	): Promise<SiteHistoryAnswer | null> {
		const asked = Promise.resolve()
			.then(() =>
				this.controller.siteHistory(run.origin, this.#index(), run.id, op),
			)
			.catch(() => null)
			.then((answer) => {
				if (answer?.state) this.#update(run, answer.state);
				return answer;
			});
		if (!wait) return asked;
		let late = false;
		let waitTimer: ReturnType<typeof setTimeout> | undefined;
		const clearWaitTimer = () => {
			if (waitTimer !== undefined) {
				clearTimeout(waitTimer);
				waitTimer = undefined;
			}
		};
		asked.then(clearWaitTimer, clearWaitTimer);
		const answer = await Promise.race([
			asked,
			new Promise<null>((resolve) => {
				waitTimer = setTimeout(() => {
					late = true;
					resolve(null);
				}, SITE_ANSWER_MS);
			}),
		]);
		// an agent slower than that (a slot's first start) is heard when it
		// answers, and the buttons follow
		if (late) asked.then(() => this.#changed());
		return answer;
	}
	#update(run: SiteRun, state: RunState) {
		if (run.known && state.touched !== run.state.touched)
			this.#touched = ++siteClock;
		run.state = state;
		run.known = true;
		// a document's activation is still awaited: ask again once it is not
		if (state.undecided && !this.#recheck) {
			this.#recheck = true;
			setTimeout(() => {
				this.#recheck = false;
				this.#enqueue(async () => {
					const current = this.#runs[this.#at];
					if (!current) return;
					await this.#ask(current, { kind: 'sync' });
					this.#changed();
				});
			}, SITE_RECHECK_MS);
		}
	}
	/** the buttons may have changed with no report of the frame's: tell the host when they did */
	#changed() {
		// (the same document: a step or go() under way still waits for the
		// next one's report)
		const info = this.historyChanged(false);
		if (info) this.controller.frameNavigated(info, this);
	}
	/** @internal the site pool: a document in a frame of the page (`source`) reported that its history moved */
	siteNested(source: Window, entry: ReportedEntry | null) {
		const top = this.element.contentWindow;
		const path = top && framePath(top, source);
		if (!path) return;
		this.#enqueue(async () => {
			const run = this.#runs[this.#at];
			if (!run) return;
			await this.#ask(run, { kind: 'nested', path, entry });
			this.#changed();
		});
	}
	/** @internal the site pool: a document of the frame (or of a frame in its page, `nested`) reported its first user activation */
	siteActivated(token: string, nested: boolean) {
		this.#enqueue(async () => {
			const run = this.#runs[this.#at];
			if (run) await this.#ask(run, { kind: 'activated', token, nested });
		});
	}
	/** the site pool: this frame's index in the page's `frames`, which the agents count too */
	#index(): number {
		const win = this.element.contentWindow;
		for (let i = 0; i < window.length; i++) if (window[i] === win) return i;
		return -1;
	}
	/** the site pool: the state of the frame's history Back or Forward goes to (the nearest one Chrome's would not pass over), null when there is none */
	#target(direction: Direction): { run: number; state: number } | null {
		const runs = this.#runs;
		const delta = direction === 'back' ? -1 : 1;
		let run = this.#at;
		let state = (runs[run]?.state.index ?? 0) + delta;
		while (run >= 0 && run < runs.length) {
			const skips = runs[run].state.skips;
			for (; state >= 0 && state < skips.length; state += delta)
				if (!skips[state]) return { run, state };
			run += delta;
			state = delta < 0 ? (runs[run]?.state.skips.length ?? 0) - 1 : 0;
		}
		return null;
	}
	/** the site pool: how many steps of the joint session history the state is from the frame's first */
	#position(run: number, state: number): number {
		let position = state;
		for (let i = 0; i < run; i++) position += this.#runs[i].state.skips.length;
		return position;
	}
	/** the site pool: whether another frame of the host changed the joint session history since `at` */
	#crossed(at: number): boolean {
		return this.controller.frames.some(
			(frame) => frame !== this && frame.#touched > at,
		);
	}
	/** the site pool: step the frame's history, within its run through the agent of its slot, else to another run */
	async #siteStep(direction: Direction): Promise<boolean> {
		const stops = this.#stops;
		await this.#queue;
		await this.#leaving;
		if (this.#stops !== stops) return false;
		const current = this.#runs[this.#at];
		if (!current) return false;
		let target = this.#target(direction);
		// within the run (or the agent never answered, and may still have
		// somewhere to go): the agent's, whose answer has the run's state
		// as it is now; a step it does not take may be one to another run
		if (!target || target.run === this.#at) {
			if (target === null && current.known) return false;
			if ((await this.#ask(current, { kind: direction }, false))?.done)
				return true;
			target = this.#target(direction);
			if (!target || target.run === this.#at) return false;
		}
		const to = this.#runs[target.run];
		const from = Math.min(target.run, this.#at);
		const between = this.#runs.slice(from, Math.max(target.run, this.#at) + 1);
		const reported = this.#nextReport();
		this.#stepping = target.run;
		this.#allowSlots();
		// the browser's own traversal, from the frame's document, when every
		// step between is one of the joint history's and no other frame
		// changed it since (Back would then move that frame, and Forward
		// finds the entries gone)
		if (
			between.every((run) => run.known && run.state.exact) &&
			!this.#crossed(this.#runs[from].at)
		) {
			const delta =
				this.#position(target.run, target.state) -
				this.#position(this.#at, current.state.index);
			const answer = await this.#ask(current, { kind: 'go', delta }, false);
			if (answer?.done) {
				this.#touched = ++siteClock;
				await reported;
				return true;
			}
		}
		// else a navigation that replaces: the frame's history keeps its
		// length, as a traversal would
		const win = this.element.contentWindow;
		if (!win) {
			this.#stepping = null;
			return false;
		}
		// (the run's agent takes the next document for the state, at the
		// address it had)
		const arrive = await this.#ask(to, { kind: 'arrive', state: target.state });
		let url = arrive?.url;
		if (!url?.startsWith(`${to.origin}/`)) {
			const routed = new URL(await this.controller.route(to.url));
			const origin = (await this.controller.siteOrigin(to.url)) ?? to.origin;
			url = `${origin}${routed.pathname}${routed.search}${routed.hash}`;
		}
		await this.#resume(url);
		// stopped meanwhile: the step is not taken
		if (this.#stops !== stops) {
			this.#stepping = null;
			return false;
		}
		this.#touched = ++siteClock;
		this.#send(url);
		win.location.replace(url);
		await reported;
		const landed = fastCanonicalOrigin(url) ?? new URL(url).origin;
		if (landed !== location.origin) this.#bounced(landed);
		return true;
	}
	/** @internal */
	report(info: NavigateInfo, settles = true) {
		// a document out of this realm's reach (./apart.ts): what its history
		// can do is the agent's to say, asked now and told when it differs
		const apart = this.apartPath();
		if (!apart) this.#apartHistory = null;
		// where the frame's history can go is the frame's, nested frames
		// included, not what the page's own navigable says
		const canGoBack = this.canGoBack;
		const canGoForward = this.canGoForward;
		if (canGoBack !== null) info.canGoBack = canGoBack;
		if (canGoForward !== null) info.canGoForward = canGoForward;
		this.lastNavigate = info;
		if (settles) {
			for (const resolve of this.#awaitingReport) resolve();
			this.#awaitingReport.clear();
		}
		this.dispatchEvent(new CustomEvent('navigate', { detail: info }));
		if (apart && !this.#askingApart) void this.apartChanged(apart);
	}
	/**
	 * @internal The frame's path from the controller's window when its
	 * document is out of this realm's reach though of its origin (a
	 * Document-Isolation-Policy of the proxy's: ./apart.ts), else null
	 */
	apartPath(): number[] | null {
		if (this.controller.siteMode || !this.#reportedApart) return null;
		const win = this.element.contentWindow;
		return win && outOfReach(win) ? framePath(window, win) : null;
	}
	/** the frame's last report came from a document out of this realm's reach (Chrome's own error page, which is too, never reports) */
	#reportedApart = false;
	/**
	 * the document of the frame's last report when it runs no inject (the
	 * page the worker answered a failed document with), whose URL only its
	 * report says
	 */
	#reportedBare: WeakRef<Document> | null = null;
	/** @internal the window the frame's document reported from */
	reportedFrom(source: Window | null) {
		this.#reportedApart = !!source && outOfReach(source);
		this.#reportedBare = null;
		if (!source || this.#reportedApart) return;
		const name = helperNames(this.controller.config).client;
		try {
			if (!(source as unknown as Record<string, unknown>)[name])
				this.#reportedBare = new WeakRef(source.document);
		} catch (error) {
			// a window gone since it posted
		}
	}
	/** what the agent last said of the history of the frame's document out of reach */
	#apartHistory: { back: boolean | null; forward: boolean | null } | null =
		null;
	#askingApart = false;
	/**
	 * @internal ask the agent what the history of the frame's document out of
	 * reach can do, and tell the host when that changed
	 */
	async apartChanged(path = this.apartPath()): Promise<void> {
		if (!path) return;
		const info = await this.controller.apartInfo(path);
		if (!info) return;
		this.#apartHistory = { back: info.canGoBack, forward: info.canGoForward };
		this.#askingApart = true;
		try {
			const changed = this.historyChanged(false);
			if (changed) this.controller.frameNavigated(changed, this);
		} finally {
			this.#askingApart = false;
		}
	}
	/** @internal the frame's window, its history told how to read its documents */
	historyWindow(): Window | null {
		const win = this.element.contentWindow;
		const name = helperNames(this.controller.config).client;
		if (win)
			bindHistory(
				win,
				(target) => clientView(target, name),
				earlierWindows(win, name),
			);
		return win;
	}
	/**
	 * @internal A document in a frame of the page reported: the last report
	 * again, with the history state it changed, or null when it did not
	 */
	historyChanged(settles = true): NavigateInfo | null {
		const last = this.lastNavigate;
		if (!last) return null;
		if (
			this.canGoBack === last.canGoBack &&
			this.canGoForward === last.canGoForward
		)
			return null;
		const info = { ...last };
		this.report(info, settles);
		return info;
	}
	/** hosts waiting for the next report (go, reload) */
	#awaitingReport = new Set<() => void>();
	/** resolves on the next report, REPORT_GRACE_MS after the frame's load event without one, or after NAVIGATION_WAIT_MS */
	#nextReport(): Promise<void> {
		return new Promise((resolve) => {
			let grace: ReturnType<typeof setTimeout> | undefined;
			const done = () => {
				clearTimeout(timer);
				clearTimeout(grace);
				this.#awaitingReport.delete(done);
				this.element.removeEventListener('load', onLoad);
				resolve();
			};
			// the report crosses message ports and usually lands a few
			// milliseconds after the frame's load event; a document that never
			// reports (an image, a download, a blocked response) resolves
			// REPORT_GRACE_MS after that event
			const onLoad = () => {
				if (grace === undefined) grace = setTimeout(done, REPORT_GRACE_MS);
			};
			const timer = setTimeout(done, NAVIGATION_WAIT_MS);
			this.element.addEventListener('load', onLoad);
			this.#awaitingReport.add(done);
		});
	}
	/** the last title the page reported, else the document's */
	get title(): string | null {
		if (this.lastNavigate) return this.lastNavigate.title;
		try {
			return this.element.contentDocument?.title ?? null;
		} catch {
			return null;
		}
	}
	/** validated .onion URL advertised by the page's Onion-Location header, or null */
	get onionLocation(): string | null {
		return this.lastNavigate?.onionLocation ?? null;
	}
	/**
	 * Navigate the frame. Resolves when the new document first reports (url,
	 * title, history state), REPORT_GRACE_MS after the frame's load event when
	 * the document is one that never reports, NAVIGATION_WAIT_MS at the most.
	 * Listen for the frame's `load` before calling when you need that event.
	 */
	async go(url: string): Promise<void> {
		if (this.called) return this.called.go(url);
		const stops = this.#stops;
		const colorScheme = frameColorScheme(this.element);
		this.controller.reportViewport(
			this.element.clientWidth,
			this.element.clientHeight,
			colorScheme,
		);
		// the extensions' tab id for its main frame's request
		this.controller.expectNavigation(this, url);
		let routed = await this.controller.route(url);
		// the site pool: the route on the origin of the URL's site, whose
		// worker is up by now
		const origin = await this.controller.siteOrigin(url);
		if (origin) {
			const path = new URL(routed);
			routed = `${origin}${path.pathname}${path.search}${path.hash}`;
			await this.controller.siteViewport(
				origin,
				this.element.clientWidth,
				this.element.clientHeight,
				colorScheme,
			);
		}
		// In a cross-origin isolated page a frame navigated as it is inserted
		// keeps its initial document's window, and with it that document's
		// 5 microsecond clock, whatever the new document is (measured): the
		// frame is navigated once it is in the document (or, one that is not
		// put there within CONNECTED_LIMIT_MS, as it was asked to be)
		if (globalThis.crossOriginIsolated === true) await connected(this.element);
		// where the frame is, for its first document's first script
		await this.controller.measureGeometry();
		// waited for from here: until the frame is navigated nothing of the
		// wait holds it, and the load of the about:blank its insertion made
		// is not taken for the new document's
		const reported = this.#nextReport();
		noteBrowserNavigation(this.historyWindow());
		// (the document it leaves may be out of this realm's reach: ./apart.ts)
		const apart = this.apartPath();
		if (apart) await this.controller.apartCommand(apart, 'typed');
		if (origin) this.#allowSlots();
		// the site pool: the run that shows the URL's origin takes the next
		// document for the host's, else the next run starts with it
		const run = this.#runs[this.#at];
		if (this.controller.siteMode) {
			if (run && run.origin === (origin ?? location.origin))
				await this.#ask(run, { kind: 'typed' });
			else this.#hostNavigation = true;
		}
		await this.#resume(routed);
		// stopped while the route was made: the navigation is never sent
		if (this.#stops !== stops) return;
		const before = this.element.contentDocument;
		this.#send(routed);
		this.element.src = routed;
		await this.#arrival(routed, reported, before, stops);
		if (origin) this.#bounced(origin);
	}
	/** the routes stop() told the worker to drop when their requests come, until when (its EARLY_STOP_MS) */
	#stopped = new Map<string, number>();
	/** the frame is sent to `routed` again: a stop the worker may still hold for it is over first */
	async #resume(routed: string) {
		const key = stripHash(routed);
		const until = this.#stopped.get(key);
		if (until === undefined) return;
		this.#stopped.delete(key);
		if (Date.now() < until)
			await this.controller.navigationSent(routed).catch(() => {});
	}
	/** the frame is sent to `routed`: what stop() drops while it waits for its answer */
	#send(routed: string) {
		this.#sent = routed;
		const loaded = () => {
			this.element.removeEventListener('load', loaded);
			if (this.#sent === routed) this.#sent = null;
		};
		this.element.addEventListener('load', loaded);
	}
	/**
	 * @internal The worker answered the navigation to `routed` with no
	 * document (a 204, a download), or the frame's document said so of the
	 * one it started (null): the frame keeps its document, and its load is
	 * over. go() and the others resolve, and the frame fires `stayed`
	 */
	stayedAt(routed: string | null) {
		if (routed !== null) {
			const sent = this.#sent;
			if (!sent || stripHash(sent) !== stripHash(routed)) return;
			this.#sent = null;
			for (const resolve of this.#awaitingReport) resolve();
			this.#awaitingReport.clear();
		}
		this.dispatchEvent(new Event('stayed'));
	}
	/**
	 * Stop the frame as a tab's Stop does (Chrome's button, or Escape): a
	 * navigation go(), reload(), back() or forward() has not sent yet is
	 * never sent, the document stops loading as on its own window.stop()
	 * (what it parsed stays; its requests in flight are given up, the
	 * worker's of its markup with them), and a navigation the frame was
	 * sent that still waits for its answer is answered by the service worker
	 * with a 204, so the browser commits nothing for it and the frame keeps
	 * its document. go() and the others resolve at once. A frame that loads
	 * nothing is left as it is.
	 */
	async stop(): Promise<void> {
		if (this.called) return this.called.stop();
		this.#stops++;
		const sent = this.#sent;
		this.#sent = null;
		for (const resolve of this.#awaitingReport) resolve();
		this.#awaitingReport.clear();
		const asked: Promise<unknown>[] = [];
		const sentFrom = sent
			? (fastCanonicalOrigin(sent) ?? new URL(sent).origin)
			: null;
		// (a navigation to a slot of the site pool is its worker's, which its
		// agent reaches. The document's own stop ends a navigation this page
		// sent a frame of its origin; one of a slot's document goes on)
		if (sent && sentFrom === location.origin) {
			// (its request may come after this: the frame's stop ends the
			// navigation, but the browser may have handed it to the worker)
			this.#stopped.set(stripHash(sent), Date.now() + EARLY_STOP_MS);
			asked.push(this.controller.stopNavigation(sent, true).catch(() => {}));
		}
		const run = this.#runs[this.#at];
		if (this.controller.siteMode && run)
			asked.push(
				this.#ask(
					run,
					sent && sentFrom === run.origin
						? { kind: 'stop', routed: sent }
						: { kind: 'stop' },
					false,
				),
			);
		else {
			const apart = this.apartPath();
			if (apart) asked.push(this.controller.apartCommand(apart, 'stop'));
			else stopWindow(this.element.contentWindow);
		}
		if (
			sent &&
			sentFrom !== location.origin &&
			(!this.controller.siteMode || sentFrom !== run?.origin)
		)
			asked.push(
				this.controller
					.siteHistory(sentFrom!, this.#index(), 0, {
						kind: 'stop',
						routed: sent,
					})
					.catch(() => null),
			);
		await Promise.all(asked);
	}
	/**
	 * Wait for the navigation the frame was just sent on (`reported`), and
	 * send it once more when a newer service worker takes over before the
	 * frame shows anything of it. Chrome stops the old worker then, and a
	 * navigation that worker was handed in that moment is never answered,
	 * nor sent to the network or the new worker: the frame kept its old
	 * document for good (measured, the first visit after a deploy). Sent
	 * again, it waits for the new worker, whose revive window holds it until
	 * this controller has shaken hands with it.
	 */
	async #arrival(
		routed: string,
		reported: Promise<void>,
		before: Document | null,
		stops: number,
	): Promise<void> {
		await arrival(
			this.element,
			routed,
			reported,
			(listener) => this.controller.onHandover(listener),
			() => this.#nextReport(),
			before,
			undefined,
			() => this.#stops === stops,
		);
	}
	/**
	 * The site pool: a navigation sent to the slot `origin` reported from
	 * this page's origin, which the slot's worker does when its agent is
	 * gone; the hub leaves that slot out from now on
	 */
	#bounced(origin: string) {
		if (this.#runs[this.#at]?.origin === location.origin)
			this.controller.siteLeftOut(origin);
	}
	/**
	 * Step the frame's history as a tab's Back and Forward do: its own
	 * entries and those of the frames in it, never the page that embeds the
	 * frame or another frame of that page (src/controller/history.ts).
	 * Resolves false when there is no entry in that direction, so a host can
	 * show its own "nothing to go back to" state.
	 */
	async back(): Promise<boolean> {
		if (this.called) return this.called.step(-1);
		if (this.controller.siteMode) return this.#siteStep('back');
		return this.#step('back');
	}
	async forward(): Promise<boolean> {
		if (this.called) return this.called.step(1);
		if (this.controller.siteMode) return this.#siteStep('forward');
		return this.#step('forward');
	}
	async #step(direction: Direction): Promise<boolean> {
		// a document out of this realm's reach is stepped by the agent
		const apart = this.apartPath();
		if (apart)
			return (await this.controller.apartCommand(apart, direction)) === true;
		const win = this.historyWindow();
		return win ? traverse(win, direction) : false;
	}
	/** whether the frame's history (nested frames included) has an entry before/after the current one; null when the browser cannot tell */
	get canGoBack(): boolean | null {
		if (this.called) return this.called.canStep(-1);
		if (this.controller.siteMode)
			return (
				this.#target('back') !== null ||
				(!this.#runs[this.#at]?.known && this.#own.back)
			);
		// (a document out of reach: what the agent said, else the page's)
		if (this.apartPath()) return this.#apartHistory?.back ?? null;
		return canTraverse(this.historyWindow(), 'back');
	}
	get canGoForward(): boolean | null {
		if (this.called) return this.called.canStep(1);
		if (this.controller.siteMode)
			return (
				this.#target('forward') !== null ||
				(!this.#runs[this.#at]?.known && this.#own.forward)
			);
		if (this.apartPath()) return this.#apartHistory?.forward ?? null;
		return canTraverse(this.historyWindow(), 'forward');
	}
	/**
	 * Reload the frame; resolves when the reloaded document first reports
	 * (false when there was no document to reload). `bypassCache` is
	 * Chrome's hard reload (Ctrl+Shift+R, LOAD_BYPASS_CACHE): the document
	 * and what it loads until its load event are fetched past the HTTP
	 * cache and the memory cache, with `Cache-Control: no-cache` and
	 * `Pragma: no-cache`; nothing kept is cleared.
	 */
	async reload(options: ReloadOptions | null = {}): Promise<boolean> {
		const { bypassCache = false } = options ?? {};
		// (the host's reload, not the page's: the extensions' transition)
		this.controller.tabReloading(this);
		// (a called frame's: a call made again, which its worker is told is a
		// hard reload)
		if (this.called) return this.called.reload({ bypassCache });
		const win = this.element.contentWindow;
		if (!win) return false;
		const stops = this.#stops;
		const run = this.#runs[this.#at];
		if (this.controller.siteMode && run) {
			// another origin's location cannot be reloaded from here: its agent can
			const reported = this.#nextReport();
			const answer = await this.#ask(
				run,
				{ kind: 'reload', hard: bypassCache },
				false,
			);
			if (answer === null && run.origin !== location.origin) {
				// the slot is left out since (its agent is gone): the document
				// again, from this page's origin
				const url = this.lastNavigate?.url;
				if (!url) return false;
				const routed = new URL(await this.controller.route(url));
				const to = (await this.controller.siteOrigin(url)) ?? location.origin;
				const address = `${to}${routed.pathname}${routed.search}${routed.hash}`;
				await this.#resume(address);
				if (this.#stops !== stops) return false;
				this.#send(address);
				win.location.replace(address);
			} else if (!answer?.done) return false;
			await reported;
			return true;
		}
		const reported = this.#nextReport();
		// a document out of this realm's reach: its location reloads only
		// from its own cluster
		const apart = this.apartPath();
		if (apart) {
			const command = bypassCache ? 'hardReload' : 'reload';
			if ((await this.controller.apartCommand(apart, command)) !== true)
				return false;
		} else {
			// (the route it reloads, for stop(): the frame's own location,
			// whose href no page can redefine)
			let href: string | null = null;
			try {
				href = win.location.href;
			} catch (error) {
				// a document of another origin (Chrome's error page)
			}
			if (href) await this.#resume(href);
			if (this.#stops !== stops) return false;
			if (href) this.#send(href);
			await reloadWindow(this.historyWindow() ?? win, bypassCache);
		}
		await reported;
		return true;
	}
	/** the URL the frame is currently showing, if it is a proxied page */
	get url(): string | null {
		// the site pool: the page is of another origin, and says where it is
		if (this.controller.siteMode) return this.lastNavigate?.url ?? null;
		// proxied pages are same-origin; their inject client exposes the real location
		try {
			const win = this.element.contentWindow as
				(Window & Record<string, { url?: { toString(): string } }>) | null;
			const client = win?.[helperNames(this.controller.config).client];
			if (client) return client.url?.toString() ?? null;
			// an error page says where it is in its report (src/server/errorPage.ts)
			const bare = this.#reportedBare?.deref();
			return bare && bare === win?.document
				? (this.lastNavigate?.url ?? null)
				: null;
		} catch {
			// a document out of this realm's reach (./apart.ts) says where it
			// is in its reports
			return this.apartPath() ? (this.lastNavigate?.url ?? null) : null;
		}
	}
}

export {
	HolyWispControlClient,
	isLoopbackHost,
	LoopbackRouter,
	parseHostsFile,
	UnifiedHostsTable,
	type HolyWispControlClientOptions,
	type HolyWispHostEntry,
	type HolyWispInfo,
	type HolyWispListenerEntry,
	type HostSource,
	type LoopbackBindIp,
	type LoopbackBinding,
	type LoopbackBindOptions,
	type LoopbackHttpHandler,
	type LoopbackHttpRequest,
	type LoopbackListenerInfo,
	type LoopbackProto,
	type UnifiedHostRecord,
};

export default StompController;

function stripHash(url: string): string {
	const hash = url.indexOf('#');
	return hash === -1 ? url : url.slice(0, hash);
}

function isHttpPrefix(url: string): boolean {
	if (url.length < 5) return false;
	if (
		(url.charCodeAt(0) | 32) !== 104 ||
		(url.charCodeAt(1) | 32) !== 116 ||
		(url.charCodeAt(2) | 32) !== 116 ||
		(url.charCodeAt(3) | 32) !== 112
	)
		return false;
	const c4 = url.charCodeAt(4);
	return c4 === 58 || ((c4 | 32) === 115 && url.charCodeAt(5) === 58);
}

function parseMaxAge(cc: string): number | null {
	const len = cc.length;
	let pos = 0;
	while (pos < len) {
		const idx = cc.indexOf('max-age=', pos);
		if (idx === -1) return null;
		if (idx > 0) {
			const prev = cc.charCodeAt(idx - 1);
			if (prev !== 32 && prev !== 9 && prev !== 44 && prev !== 59) {
				pos = idx + 8;
				continue;
			}
		}
		let i = idx + 8;
		const start = i;
		while (i < len) {
			const c = cc.charCodeAt(i);
			if (c < 48 || c > 57) break;
			i++;
		}
		if (i > start) {
			const value = Number(cc.slice(start, i));
			return Number.isFinite(value) ? value : null;
		}
		pos = i;
	}
	return null;
}

function isExtensionId(id: string): boolean {
	if (id.length !== 32) return false;
	for (let i = 0; i < 32; i++) {
		const c = id.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
}

const PRELOAD_LINK_RE = /<link\b[^>]*>/gi;
const PRELOAD_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;
const PRELOAD_HREF_RE = /\bhref\s*=\s*["']([^"']+)["']/i;
const PRELOAD_REL_RE = /\brel\s*=\s*["']([^"']+)["']/i;
const PRELOAD_AS_RE = /\bas\s*=\s*["']([^"']+)["']/i;

function fastLowerHeaderName(k: string): string {
	switch (k) {
		case 'content-type':
		case 'Content-Type':
			return 'content-type';
		case 'content-length':
		case 'Content-Length':
			return 'content-length';
		case 'content-encoding':
		case 'Content-Encoding':
			return 'content-encoding';
		case 'cache-control':
		case 'Cache-Control':
			return 'cache-control';
		case 'set-cookie':
		case 'Set-Cookie':
			return 'set-cookie';
		case 'location':
		case 'Location':
			return 'location';
		case 'date':
		case 'Date':
			return 'date';
		case 'etag':
		case 'ETag':
			return 'etag';
		case 'server':
		case 'Server':
			return 'server';
		case 'vary':
		case 'Vary':
			return 'vary';
		case 'connection':
		case 'Connection':
			return 'connection';
		case 'expires':
		case 'Expires':
			return 'expires';
		case 'last-modified':
		case 'Last-Modified':
			return 'last-modified';
		case 'access-control-allow-origin':
		case 'Access-Control-Allow-Origin':
			return 'access-control-allow-origin';
		case 'strict-transport-security':
		case 'Strict-Transport-Security':
			return 'strict-transport-security';
		case 'x-content-type-options':
		case 'X-Content-Type-Options':
			return 'x-content-type-options';
		case 'content-security-policy':
		case 'Content-Security-Policy':
			return 'content-security-policy';
		case 'origin':
		case 'Origin':
			return 'origin';
		case 'user-agent':
		case 'User-Agent':
			return 'user-agent';
		case 'cookie':
		case 'Cookie':
			return 'cookie';
		case 'accept-language':
		case 'Accept-Language':
			return 'accept-language';
		default:
			return k.toLowerCase();
	}
}

function fastUpperMethod(method: string): string {
	return method === 'GET' ||
		method === 'POST' ||
		method === 'HEAD' ||
		method === 'PUT' ||
		method === 'DELETE'
		? method
		: method.toUpperCase();
}

export function fastLowerHost(raw: string): string | null {
	const len = raw.length;
	let start = 0;
	if (raw.startsWith('https://')) start = 8;
	else if (raw.startsWith('http://')) start = 7;
	else if (raw.startsWith('wss://')) start = 6;
	else if (raw.startsWith('ws://')) start = 5;
	if (start !== 0) {
		let i = start;
		let labelStart = start;
		let prev = 0;
		let end = len;
		let valid = true;
		while (i < len) {
			const c = raw.charCodeAt(i);
			if (c === 47 || c === 63 || c === 35) {
				end = i;
				break;
			}
			if (c === 46) {
				if (i === labelStart || prev === 45) {
					valid = false;
					break;
				}
				labelStart = i + 1;
			} else if (c === 45) {
				if (i === labelStart) {
					valid = false;
					break;
				}
				if (
					i === labelStart + 2 &&
					raw.charCodeAt(i - 2) === 120 &&
					raw.charCodeAt(i - 1) === 110 &&
					raw.charCodeAt(i + 1) === 45
				) {
					valid = false;
					break;
				}
			} else if ((c < 97 || c > 122) && (c < 48 || c > 57)) {
				valid = false;
				break;
			}
			prev = c;
			i++;
		}
		if (valid && end > start && end > labelStart && prev !== 45) {
			const lastFirst = raw.charCodeAt(labelStart);
			if (lastFirst >= 97 && lastFirst <= 122) return raw.slice(start, end);
		}
	}
	if (!raw || raw.indexOf(':') === -1) return null;
	try {
		return new URL(raw).hostname;
	} catch {
		return null;
	}
}
