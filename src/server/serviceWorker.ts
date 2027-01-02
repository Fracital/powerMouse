import { BareCompatibleClient } from '@mercuryworkshop/proxy-transports';
import type { SiteShields } from '../blocker/types';
import { utf8Bytes } from '../byteString';
import type GenericCodec from '../Codecs';
import {
	assetName,
	Config,
	ConfigCodec,
	DEFAULT_ASSETS,
	sealedFromHost,
	type BundleAsset,
} from '../config';
import { switchesGroup, type OpenerFacts } from '../coop';
import type { HopPolicy } from '../csp';
import { extensionOfURL } from '../extensions/origin';
import { isolationResponseHeaders, SERVED_EMBEDDER_POLICY } from '../isolation';
import {
	kindPartition,
	partitionOf,
	partitionSite,
	registrableDomain,
	siteOf as schemefulSite,
} from '../partition';
import {
	forgetPasskeysOf,
	passkeyCommand,
	runCeremony,
} from '../passkeys/authenticator';
import { storeName } from '../profile';
import { nestedMarkOfKind, nestedTopOf } from '../rewriteHTML';
import { addRouteScope, proxyOrigins, unwrapRoute } from '../routeURL';
import { SW_ROUTE, type ApiReply } from '../serviceWorkerTypes';
import { getPublicSuffix } from '../suffix';
import { SYNC_ANSWER_HEADER, SYNC_PROBE_HEADER } from '../syncAsk';
import HandoffTransport, {
	CONTROLLER_REPLACED,
	CONTROLLER_RETIRED,
} from '../transport/HandoffTransport';
import {
	ABORT_REQUEST,
	BLOB_MINTED,
	BlobMintedMessage,
	BLOCKER_SERVE,
	BlockerServeMessage,
	CLIENT_HINTS,
	ClientHintsReport,
	CONTROLLER_CLIENT,
	CONTROLLER_CLOSE,
	CONTROLLER_INIT,
	CONTROLLER_MODULES,
	CONTROLLER_RPC,
	Controllerbound,
	ControllerClientMessage,
	ControllerCloseMessage,
	ControllerInitMessage,
	ControllerModulesMessage,
	EXTENSION_CHANGES,
	EXTENSIONS_SERVE,
	ExtensionsServeMessage,
	HARD_LOADED,
	IMAGES_SEEN,
	INIT_PAGE_MODULES,
	INIT_REMOTE_TRANSPORT,
	InitPageModulesMessage,
	InitRemoteTransportMessage,
	INLINE_DOCUMENT,
	InlineDocumentMessage,
	LEGACY_FS_CLEARED,
	LOAD_CHANNEL,
	LoadChannelMessage,
	NAVIGATION_HINT,
	NavigationHintMessage,
	PASSKEY,
	PasskeyMessage,
	PERMISSION,
	PermissionMessage,
	postToPort,
	RequestInfo,
	ReviveMessage,
	ServiceWorkerApiMessage,
	SiteArrival,
	SRCDOC_CLAIM,
	SRCDOC_VOUCH,
	STANDBY_DECLINED,
	StandbyDeclined,
	SW_API,
	SW_REVIVE,
	SWbound,
	SYNC_RELAY_ROUTE,
	TRANSPORT_GONE,
	type SrcdocMessage,
} from '../transport/messages';
import RemoteTransport from '../transport/RemoteTransport';
import { RpcHelper } from '../transport/rpc';
import {
	canonicalHttpSpan,
	fastCanonicalHost,
	fastCanonicalOrigin,
} from '../urlShape';
import {
	BUILD,
	DOCUMENT,
	DOCUMENT_FULL,
	LIBRARY,
	REWRITE_GENERATION,
} from '../version';
import {
	isLinkRoute,
	LINK_SEGMENT,
	makesSelfLink,
	sameContext,
	selfContext,
	type VisitedContext,
} from '../visited';
import { suffixListPin } from '../wasm/suffix';
import {
	adoptModules,
	heldModules,
	modulesComing,
	SERVING_MEMORY_LIMIT,
	setMemoryLimit,
} from '../wasm/thread';
import { allowApartAgent, apartClient } from './apartAgent';
import { knownOriginOf, knownTopSiteOf, recordBlobOrigin } from './blobOrigins';
import { Blocker, heardBlockerBytes } from './blocker';
import { memoryCache, parseHttpDateCached } from './cache';
import {
	allowCallToken,
	answerOf,
	callable,
	calledEvent,
	callPage,
	callPageResponse,
	isCall,
	isCallPage,
	useDialers,
} from './called';
import { legacyFileSystemCleared } from './clearSiteData';
import {
	hintsDocument,
	recordReport as recordClientHintsReport,
} from './clientHints';
import {
	BrowserCookieArray,
	forScript,
	jarWrittenElsewhere,
	onJarChange,
} from './Cookies';
import createServer, {
	addressCodec,
	addressHub,
	openDatabasesEarly,
	publicSuffix,
	servedSealedCodec,
	slotHome,
	StompServer,
} from './createServer';
import { swEdgeBundle } from './edgeBundle';
import { errorReportScript, hostErrorPage } from './errorPage';
import { extensionCommand } from './extensions/api';
import { extensionRegistry } from './extensions/registry';
import { webStore } from './extensions/webstore';
import { forgetAuthorizations } from './httpAuth';
import { identityDone, identityState } from './identityStates';
import { INLINE_MAX, isInlineToken, putInline } from './inline';
import { openLoadChannel, servedLoadClient } from './loadGrants';
import {
	awaitNavigationHintPeek,
	noteHostNavigation,
	peekNavigationHint,
	recordNavigationChain,
	recordNavigationHint,
} from './navigationHints';
import { passkeyCeremony } from './passkeys';
import {
	decide,
	deviceOp,
	deviceSalt,
	documentStates,
	forgetDeviceIds,
	isSimulatedPermission,
	settle,
} from './permissions';
import { RemoteBlocker, serveBlocker } from './remoteBlocker';
import { RemoteExtensions, serveExtensions } from './remoteExtensions';
import {
	goneClients,
	noteBlobWorker,
	noteRequestClients,
	requestOwner,
} from './requestClients';
import { RewriteCache } from './rewriteCache';
import { RewritePool } from './rewritePool';
import {
	abortRequest,
	blobResponses,
	bundleRequested,
	departingMixedContent,
	hardLoadEnded,
	imagesSeen,
	navigationSent,
	noteRequest,
	setNavigationStayed,
	siteArrived,
	siteBetween,
	siteDeparture,
	stopNavigation,
} from './rewrites';
import { matchScriptSource, SOURCE_ROUTE } from './scriptSources';
import { ApiError, serviceWorkers, type WorkerHost } from './serviceWorkers';
import { contextArrived, contextDeparture } from './siteContext';
import { boundClient, claim, vouch } from './srcdocVouches';
import {
	rememberVisitedHop,
	takeVisitedHop,
	visitedArrived,
	type VisitedHop,
} from './visitedHops';

interface ControllerRef {
	/** the controller's address: its scope plus its id */
	directory: string;
	config: Config;
	port: MessagePort;
	rpc: RpcHelper<SWbound, Controllerbound>;
	/** the controller's transport, over the second port or the rpc port */
	transport: HandoffTransport;
	/**
	 * the StompController instance that registered it (its handshakes all
	 * name it): a handshake that names it again is that controller over a
	 * new channel, never another controller taking the address
	 */
	token?: string;
	/** let go of: what was in flight on it is answered, then it closes (drainController) */
	draining?: boolean;
	/** the controller's rewrite workers, when it started any */
	pool?: RewritePool;
	server: Promise<StompServer>;
	ready?: StompServer;
	/**
	 * the client that registered it (the host page, or the controller frame).
	 * A document request at the address is served only while that client is
	 * fully active (not in the back/forward cache, not prerendering); the ref
	 * itself goes only when the port closes
	 */
	client?: string;
	/** the client that registered it, which alone may close it or re-point `client` */
	owner?: string;
	/** registration order: the newest live controller of a scope takes over an address whose controller is gone */
	serial: number;
	/** the emulated service workers' host in this controller, unless `serviceWorkers` is off */
	host?: WorkerHost;
	/**
	 * the site pool (src/controller/sitePool.ts): this origin is a slot, and
	 * these are the slots of the sites this worker asked about (a site keeps
	 * its slot)
	 */
	slots?: Map<string, string>;
	/** this origin is a slot of the site pool (its documents ask for an agent cluster of their own) */
	slot?: boolean;
	/** lets go of the wait for the modules its handshake's port brings (portModules) */
	dropModules?: () => void;
	/** initRemoteTransport may name the page's client (ControllerInitMessage.transportClients) */
	transportClients?: boolean;
}

function canonicalHostStart(url: string): number {
	const len = url.length;
	if (
		len > 8 &&
		url.charCodeAt(0) === 104 &&
		url.charCodeAt(1) === 116 &&
		url.charCodeAt(2) === 116 &&
		url.charCodeAt(3) === 112
	) {
		if (
			url.charCodeAt(4) === 115 &&
			url.charCodeAt(5) === 58 &&
			url.charCodeAt(6) === 47 &&
			url.charCodeAt(7) === 47
		) {
			return 8;
		}
		if (
			url.charCodeAt(4) === 58 &&
			url.charCodeAt(5) === 47 &&
			url.charCodeAt(6) === 47
		) {
			return 7;
		}
		return -1;
	}
	if (len > 5 && url.charCodeAt(0) === 119 && url.charCodeAt(1) === 115) {
		if (
			len > 6 &&
			url.charCodeAt(2) === 115 &&
			url.charCodeAt(3) === 58 &&
			url.charCodeAt(4) === 47 &&
			url.charCodeAt(5) === 47
		) {
			return 6;
		}
		if (
			url.charCodeAt(2) === 58 &&
			url.charCodeAt(3) === 47 &&
			url.charCodeAt(4) === 47
		) {
			return 5;
		}
		return -1;
	}
	return -1;
}

function canonicalHostEnd(url: string, hostStart: number): number {
	const len = url.length;
	let i = hostStart;
	let lastLabelStart = hostStart;
	let prevDot = false;
	for (; i < len; i++) {
		const c = url.charCodeAt(i);
		if (c === 47 || c === 63 || c === 35) break;
		if (c === 46) {
			if (i === hostStart || prevDot) return -1;
			prevDot = true;
			lastLabelStart = i + 1;
			continue;
		}
		prevDot = false;
		const isLowerAlpha = c >= 97 && c <= 122;
		const isDigit = c >= 48 && c <= 57;
		if (!isLowerAlpha && !isDigit && c !== 45) return -1;
	}
	if (i === hostStart || prevDot) return -1;
	// Require the last label to start with [a-z] so IPv4/numeric/hex hosts use URL.
	const lastStart = url.charCodeAt(lastLabelStart);
	if (lastStart < 97 || lastStart > 122) return -1;
	return i;
}

function isCanonicalSameOrigin(initiator: string, url: string): boolean {
	const startA = canonicalHostStart(initiator);
	if (startA === -1) return false;
	const startB = canonicalHostStart(url);
	if (startB === -1) return false;
	// Even start offsets (8=https, 6=wss) are secure; odd (7=http, 5=ws) are not.
	if ((startA & 1) !== (startB & 1)) return false;
	const endA = canonicalHostEnd(initiator, startA);
	if (endA === -1) return false;
	const endB = canonicalHostEnd(url, startB);
	if (endB === -1) return false;
	const hostLen = endA - startA;
	if (hostLen !== endB - startB) return false;
	return initiator.slice(startA, endA) === url.slice(startB, endB);
}

/**
 * The fetch-metadata site of a request from `initiator` to `url`, which a
 * page's WebSocket handshake takes its SameSite cookies by: decided as for
 * a fetch (siteBetween)
 */
function originOf(url: string): string {
	return fastCanonicalOrigin(url) ?? new URL(url).origin;
}

function siteOf(
	initiator: string,
	url: string,
): 'same-origin' | 'same-site' | 'cross-site' {
	if (!initiator || !url) return 'cross-site';
	if (isCanonicalSameOrigin(initiator, url)) return 'same-origin';
	if (initiator.indexOf(':') === -1 || url.indexOf(':') === -1)
		return 'cross-site';
	const fromStr = initiator.startsWith('ws://')
		? 'http://' + initiator.slice(5)
		: initiator.startsWith('wss://')
			? 'https://' + initiator.slice(6)
			: initiator;
	const toStr = url.startsWith('ws://')
		? 'http://' + url.slice(5)
		: url.startsWith('wss://')
			? 'https://' + url.slice(6)
			: url;
	const fromOrig = fastCanonicalOrigin(fromStr);
	const toOrig = fastCanonicalOrigin(toStr);
	if (fromOrig !== null && toOrig !== null) {
		if (fromOrig === toOrig) return 'same-origin';
		if (fromOrig.charCodeAt(4) !== toOrig.charCodeAt(4)) return 'cross-site';
		const fromHost = fastCanonicalHost(fromStr);
		const toHost = fastCanonicalHost(toStr);
		if (fromHost !== null && fromHost === toHost) return 'same-site';
	}
	try {
		const from = new URL(fromStr);
		const to = new URL(toStr);
		// schemeful same-site: ws is http, wss is https (case-insensitive via URL.protocol)
		if (from.protocol === 'ws:') from.protocol = 'http:';
		else if (from.protocol === 'wss:') from.protocol = 'https:';
		if (to.protocol === 'ws:') to.protocol = 'http:';
		else if (to.protocol === 'wss:') to.protocol = 'https:';
		return siteBetween(from, to);
	} catch (error) {
		return 'cross-site';
	}
}

/**
 * one controller per address (`/stomp/<id>/`): the controllers of a scope
 * (two host tabs on `/stomp/`) live side by side and share the scope's
 * stores (createServer); only the same id again replaces
 */
const controllers = new Map<string, ControllerRef>();
// a navigation answered with no document (a 204, a download): every
// controller hears of it, and the one whose frame was sent there ends its
// load (Frame's `stayed`)
setNavigationStayed((routed) => {
	for (const ref of controllers.values())
		ref.rpc.call('navigationStayed', routed).catch(() => {});
});

// this thread rewrites a site's scripts whenever no rewrite worker does:
// its instances keep what a large one needed for the next
setMemoryLimit(SERVING_MEMORY_LIMIT);

let serials = 0;

/**
 * the least a slot of the site pool keeps of its rewriter instance's memory
 * between documents (SERVING_MEMORY_LIMIT shared out): a document of 500 KB
 * or so, past which an instance is made again for each one
 */
const SLOT_MEMORY_LIMIT = 16 * 1024 * 1024;

/**
 * a slot of the site pool: each hub's worker's blocker, by the
 * controller's address (two hubs may name other lists), asked over the
 * newest handshake's port
 */
const remoteBlockers = new Map<string, RemoteBlocker>();
/** and its extensions (./remoteExtensions.ts): a slot's worker keeps none */
const remoteExtensions = new Map<string, RemoteExtensions>();

/** the time a handshake's modules get to follow on its port (ControllerInitMessage.modulesOnPort) */
const PORT_MODULES_MS = 10000;
/**
 * The modules a handshake's port brings first (a CONTROLLER_MODULES),
 * adopted as the handshake's own are (heldModules waits for them);
 * nothing when the port closes or brings none in PORT_MODULES_MS. The
 * function returned lets the wait go when this worker closes the port
 * itself (forget): a port closed at this end hears no close, and a
 * registration replaced at once kept the blocker's first build waiting
 */
function portModules(port: MessagePort): () => void {
	let drop = () => {};
	const adopted = new Promise<void>((resolve) => {
		const stop = () => {
			port.removeEventListener('message', take);
			port.removeEventListener('close', none);
			clearTimeout(timer);
		};
		const none = () => {
			stop();
			resolve();
		};
		const take = (event: MessageEvent) => {
			const message = (event.data as Record<string, unknown> | null)?.[
				CONTROLLER_MODULES
			] as ControllerModulesMessage | undefined;
			if (typeof message?.modules !== 'object' || message.modules === null)
				return;
			stop();
			heardBlockerBytes(message.modules);
			resolve(adoptModules(message.modules));
		};
		const timer = setTimeout(none, PORT_MODULES_MS);
		port.addEventListener('message', take);
		port.addEventListener('close', none);
		drop = none;
	});
	modulesComing(adopted);
	return drop;
}

const QUICK_LOAD_MSG = 'stomp:quick-load';

function registerController(
	{
		directory,
		config: given,
		rewritePool,
		modules,
		modulesOnPort,
		transportClients,
		adblock,
		standby,
		codecKey,
		slot,
		slots,
		pooled,
		token,
		quickLoad,
		edgeBundle,
	}: ControllerInitMessage & { quickLoad?: boolean; edgeBundle?: boolean },
	ports: MessagePort[],
	client?: string,
) {
	// an offer for a worker that lost this controller: this one has it. It
	// says so before the ports go, so the controller lets its end go at once
	// and knows this run is up (it offers no other for a while)
	if (standby && controllers.has(directory)) {
		try {
			ports[0]?.postMessage({
				[STANDBY_DECLINED]: { instance: INSTANCE } satisfies StandbyDeclined,
			});
		} catch {
			// controller port already closed
		}
		for (const port of ports) {
			try {
				port.close();
			} catch {
				// controller port already closed
			}
		}
		return;
	}
	// the controller's wasm modules, for this thread (src/wasm/thread.ts):
	// compiled behind the handshake, the JavaScript rewriters answer until then
	heardBlockerBytes(modules);
	void adoptModules(modules);
	const dropModules =
		modulesOnPort && ports[0] ? portModules(ports[0]) : undefined;
	// the handshake's ports: the rpc's, the transport's when it lives in the
	// controller's worker, then one per rewrite worker
	const poolPorts =
		rewritePool && rewritePool.ports > 0
			? ports.splice(Math.max(1, ports.length - rewritePool.ports))
			: [];
	// (a slot of the site pool: then the host's cookie jar's, the hub's
	// blocker's and the hub's extensions')
	const [port, transportPort, jarPort, blockerPort, extensionsPort] = ports;
	// the slots' workers write the hub's jar through its jar server
	if (slot || pooled) jarWrittenElsewhere();
	// the pool's workers share one process: each slot keeps its share of
	// the memory cache's budget, and of the memory its rewriter's instance
	// keeps between documents (at least SLOT_MEMORY_LIMIT)
	if (slot) {
		memoryCache.share(slots ?? 1);
		setMemoryLimit(
			Math.max(
				SLOT_MEMORY_LIMIT,
				Math.floor(SERVING_MEMORY_LIMIT / Math.max(1, slots ?? 1)),
			),
		);
	}
	let remoteBlocker: RemoteBlocker | undefined;
	if (slot && blockerPort) {
		remoteBlocker = remoteBlockers.get(directory) ?? new RemoteBlocker();
		remoteBlockers.set(directory, remoteBlocker);
		remoteBlocker.bind(blockerPort);
	}
	let slotExtensions: RemoteExtensions | undefined;
	if (slot && extensionsPort) {
		slotExtensions = remoteExtensions.get(directory) ?? new RemoteExtensions();
		remoteExtensions.set(directory, slotExtensions);
		slotExtensions.bind(extensionsPort);
	}
	const pool = poolPorts.length
		? new RewritePool(poolPorts, rewritePool!.timeout)
		: undefined;
	const existing = controllers.get(directory);

	if (
		existing &&
		token !== undefined &&
		existing.token === token &&
		existing.owner === client
	) {
		// the same controller shaking hands again (a rebind, a revive it could
		// not place, a standby offer taken while its handshake was on the
		// way): what is in flight on the channel it had is answered there.
		// Its emulated service workers are started again (it stopped them)
		serviceWorkers.dropHost(directory);
		drainController(existing);
	} else if (existing) {
		// another controller takes the address. It hears why its calls fail
		// before the port goes; what was in flight on its transport is sent
		// again through this one where that is safe (HandoffTransport)
		existing.rpc.call('replaced', undefined).catch(() => {});
		forget(existing, CONTROLLER_REPLACED);
	}

	// a controller bundle from before addresses sends no scope: its directory
	// is the scope
	const config: Config = { ...given, scope: given.scope || given.directory };
	if (typeof quickLoad === 'boolean') {
		swEdgeBundle.setReadyState(quickLoad);
	}
	if (typeof edgeBundle === 'boolean') {
		swEdgeBundle.setEnabled(edgeBundle);
	}
	// a URL under the scope is already a route: routeURL unwraps it
	addRouteScope(location.origin, config.scope);
	// the site pool: the hub's and every slot's origin are the proxy's too
	for (const origin of proxyOrigins(config))
		addRouteScope(origin, config.scope);

	// a controller whose transport lives in its worker sends a second port,
	// served from there; otherwise the transport shares the rpc port
	const transport = new HandoffTransport(
		new RemoteTransport(transportPort ?? port),
		async () => {
			// the registration at the address now, when it is another one
			// (another controller, or this one over a new channel) that reads
			// its routes as this one did
			const now = controllers.get(directory);
			if (!now || now === ref || now.config.codec !== config.codec)
				return undefined;
			await now.server;
			return now.transport;
		},
	);
	// the host's request log, only when it asked: one RPC per request. The
	// rpc is created below; requests only arrive once it exists
	function report(info: RequestInfo) {
		// a worker's request names the document that made the worker
		const send = (owner?: string) => {
			let payload = info;
			if (owner) {
				payload = {
					url: info.url,
					method: info.method,
					destination: info.destination,
					status: info.status,
					ms: info.ms,
					cached: info.cached,
					bytes: info.bytes,
					owner,
				};
				if (info.revalidated !== undefined)
					payload.revalidated = info.revalidated;
				if (info.rewriteCache !== undefined)
					payload.rewriteCache = info.rewriteCache;
				if (info.rewriteIn !== undefined) payload.rewriteIn = info.rewriteIn;
				if (info.rewriteBy !== undefined) payload.rewriteBy = info.rewriteBy;
				if (info.error !== undefined) payload.error = info.error;
				if (info.kind !== undefined) payload.kind = info.kind;
				if (info.client !== undefined) payload.client = info.client;
				if (info.rule !== undefined) payload.rule = info.rule;
			}
			rpc.call('request', payload).catch(() => {});
		};
		const owner = info.client ? requestOwner(info.client) : undefined;
		if (owner instanceof Promise) owner.then(send, () => send());
		else send(owner);
	}
	const server = createServer(
		config,
		transport,
		config.requestLog ? report : undefined,
		pool,
		adblock,
		codecKey,
		slot && jarPort
			? {
					port: jarPort,
					// the agent that shook hands (its tab may close before an older one)
					alive: () =>
						client
							? self.clients.get(client).then((found) => found !== undefined)
							: Promise.resolve(true),
				}
			: undefined,
		remoteBlocker,
		// (the rpc is made below; nothing asks before a request arrives)
		() => rpc.call('isolationEngine', undefined),
		() => rpc.call('blobProbe', undefined),
		(client) => void rpc.call('isolationWanted', client).catch(() => {}),
		() => void rpc.call('apartServed', undefined).catch(() => {}),
		() => rpc.call('syncFreezes', undefined),
		slotExtensions,
	);

	const rpc = new RpcHelper<SWbound, Controllerbound>(
		{
			codecKey: async () => [(await server).codecKey, []],
			siteOf: async (url) => [schemefulSite(url, publicSuffix), []],
			arrive: async (arrival) => {
				expectArrival(arrival);
			},
			route: async (url) => [(await server).route(url), []],
			typed: async (routed) => {
				navigationSent(routed);
				noteHostNavigation((await server).realURL(routed));
			},
			stopNavigation: async ({ routed, early }) => {
				stopNavigation(routed, early === true);
			},
			navigationSent: async (routed) => {
				navigationSent(routed);
			},
			serviceWorkerUnstarted: async (id) => {
				serviceWorkers.unstarted(id);
			},
			callToken: async ({ token, routed }) => {
				const ready = await server;
				let target: URL | null = null;
				try {
					// (a call a slot whose agent is gone sent back here is held
					// for its marked route, HOMED_SEGMENT, and judged as the
					// route without the mark)
					target = new URL(unhomed(new URL(routed, location.origin).href));
				} catch (error) {
					// no URL: refused below
				}
				if (
					config.dialing !== true ||
					!target ||
					target.origin !== location.origin ||
					!target.pathname.startsWith(directory) ||
					ready.realURL(target.href) === target.href ||
					!allowCallToken(
						token,
						new URL(routed, location.origin).href,
						directory,
					)
				)
					throw new Error('Stomp: no call of this route');
			},
			unroute: async (url) => {
				const ready = await server;
				const real = ready.realURL(url);
				return [real === url ? null : real, []];
			},
			rules: async (rules) => {
				(await server).setRules(rules);
			},
			apartAgent: async ({ token, script }) => {
				allowApartAgent(token, script);
			},
			clearCache: async () => {
				await (await server).clearCache();
			},
			forgetDeviceIds: async (origin) => {
				let host: string | undefined;
				try {
					if (origin)
						host = fastCanonicalHost(origin) ?? new URL(origin).hostname;
				} catch (error) {
					return;
				}
				await forgetDeviceIds(host);
				forgetAuthorizations(origin ? (name) => name === host : undefined);
			},
			shields: async (payload) => {
				// the controller sends { list, seed }; an array is the legacy
				// list-only shape (and the remote controller's frame hop)
				const { list, seed } = Array.isArray(payload)
					? { list: payload, seed: undefined }
					: (payload as { list: SiteShields[]; seed?: number });
				(await server).setShields(list, seed);
			},
			adblock: async ({ init, refresh }) => {
				await (await server).reloadBlocker(init, !!refresh);
			},
			forgetStorage: async (origin) => {
				await (await server).forgetStorage(origin);
				// a site's passkeys are its data too (docs/passkeys.md)
				try {
					await forgetPasskeysOf(
						fastCanonicalHost(origin) ?? new URL(origin).hostname,
					);
				} catch (error) {
					// not an origin, or no store
				}
			},
			passkeys: async (command) => [await passkeyCommand(command), []],
			modules: async () => [await heldModules(), []],
			suffixList: async () => {
				await heldModules();
				return [suffixListPin(), []];
			},
			socket: async ({ url, source, type, client }) => {
				// a WebSocket never passes this worker: the controller asks from
				// its handshake hook and refuses the socket on a yes
				// a WebSocket the site's shields let through (shields down, or the
				// blocker in "allow all") is not refused; a host with no entry is
				// checked as before. The shields are its tab's top-level page's,
				// as a request's are (rewrites.ts clientShieldsHostOf); a socket
				// whose client the worker cannot place is keyed by the document
				// that opens it
				const srv = await server;
				let socketHost: string;
				try {
					socketHost = source
						? (fastCanonicalHost(source) ?? new URL(source).hostname)
						: '';
				} catch (error) {
					socketHost = '';
				}
				if (typeof client === 'string')
					socketHost = (await srv.shieldsHostOf(client)) ?? socketHost;
				// the extensions' rules (src/server/dnr.ts) first: the site's
				// shields are the built-in blocker's, not theirs
				const ruled = srv.dnr.socketBlocked(
					url,
					source,
					type,
					typeof client === 'string' ? client : undefined,
				);
				// standard mode leaves a socket of its top-level page's site to
				// the host's own filters (Blocker.decide says why), as it does an
				// HTTP request (rewrites.ts): a frame of another site that opens
				// one to its own site is a third party, and the lists judge it.
				// The top is its client's, as the worker finds a request's; a
				// socket whose client the worker cannot place is judged by the
				// document's own site (a top-level document's is its top)
				let firstParty = false;
				try {
					const suffix = (host: string) => getPublicSuffix(host, true);
					const topSite =
						srv.shields.standard(socketHost) && typeof client === 'string'
							? await srv.topSiteOf(client)
							: null;
					firstParty =
						srv.shields.standard(socketHost) &&
						registrableDomain(
							fastCanonicalHost(url) ?? new URL(url).hostname,
							suffix,
						) ===
							(topSite !== null
								? topSite.slice(topSite.indexOf('//') + 2)
								: registrableDomain(socketHost, suffix));
				} catch (error) {
					// no URL: every list judges it
				}
				const blocked =
					!!ruled ||
					(srv.shields.blocks(socketHost) &&
						!!(await srv.blocker?.socket(url, source, type, firstParty)));
				if (blocked && config.requestLog)
					report({
						url,
						method: type ? 'CONNECT' : 'GET',
						destination: type ?? 'websocket',
						status: 0,
						ms: 0,
						cached: false,
						bytes: null,
						error: ruled?.action
							? `blocked by extension ${ruled.action.extensionId}, rule ${ruled.action.ruleId}`
							: 'blocked by the content blocker',
						kind: 'blocked',
					});
				return [blocked, []];
			},
			hostReload: async (mode) => {
				(await server).hostReloaded(mode);
			},
			historyStep: async (url) => {
				if (typeof url === 'string') (await server).historyStepped(url);
			},
			hardReload: async (url) => {
				if (typeof url === 'string') (await server).hardReloaded(url);
			},
			// the controller shook hands again (with this worker or another):
			// this channel answers what is in flight on it, then closes
			retire: async () => {
				drainController(ref);
			},
			hsts: async (asked) => [await (await server).hstsSocket(asked), []],
			goneClients: async (asked) => {
				const gone = Array.isArray(asked) ? await goneClients(asked) : [];
				// (a gone document's frame no longer holds allowAllRequests)
				if (gone.length) {
					const { dnr } = await server;
					for (const id of gone) dnr.forgetClient(id);
				}
				return [gone, []];
			},
			dnr: async (command) => [await (await server).dnr.command(command), []],
			extensions: async (command) => {
				await server;
				return [
					await extensionCommand(extensionRegistry, command, async (url) => {
						// the Web Store's download, through this controller's transport
						const response = await new BareCompatibleClient(transport).fetch(
							url,
						);
						if (response.status !== 200)
							throw new Error(`the update service answered ${response.status}`);
						return new Uint8Array(await response.arrayBuffer());
					}),
					[],
				];
			},
			cookies: async (command) => {
				const { cookies } = await server;
				switch (command.op) {
					case 'get': {
						const jar = await cookies.get(
							command.url,
							// a context in a partition is another site's to the jar,
							// as its document.cookie is
							command.partitionKey !== undefined
								? {
										site: 'cross-site',
										partitionKey: command.partitionKey,
									}
								: command.initiator
									? { site: siteOf(command.initiator, command.url) }
									: {},
						);
						if (
							(command as { includeHttpOnly?: boolean }).includeHttpOnly ===
							false
						) {
							const docJar = new BrowserCookieArray();
							for (const cookie of jar) {
								if (!cookie.httpOnly) docJar.push(cookie);
							}
							return [command.header ? docJar.header() : docJar.toString(), []];
						}
						// a handshake's Cookie field is bytes, as a request's is
						return [command.header ? jar.header() : jar.toString(), []];
					}
					case 'set':
						// the host's Set-Cookie is text, where a response's is
						// bytes (Cookies.ts parseCookie): as its UTF-8 bytes
						await cookies.set(
							typeof command.setCookie === 'string'
								? utf8Bytes(command.setCookie)
								: command.setCookie.map(utf8Bytes),
							command.url,
							(command as { source?: 'http' | 'script' }).source === 'script'
								? 'script'
								: 'http',
						);
						return [undefined, []];
					case 'list':
						return [await cookies.list(command.origin), []];
					case 'clear': {
						await cookies.clear(command.origin);
						// the device ids of the host's origins go with its cookies
						let host: string | undefined;
						try {
							if (command.origin)
								host =
									fastCanonicalHost(command.origin) ??
									new URL(command.origin).hostname;
						} catch (error) {
							// not a URL: the jar refused it above
						}
						await forgetDeviceIds(host);
						// and what their HTTP authentication answered (httpAuth)
						forgetAuthorizations(
							command.origin ? (name) => name === host : undefined,
						);
						return [undefined, []];
					}
				}
			},
		},
		CONTROLLER_RPC,
		(data, transfer) => postToPort(port, data, transfer),
	);

	port.addEventListener('message', (event) => rpc.receive(event.data));
	// a slot: a port of the hub's blocker that closed is asked for again
	if (remoteBlocker)
		remoteBlocker.renew = () => rpc.call('blockerPort', undefined);
	// and of its extensions
	if (slotExtensions)
		slotExtensions.renew = () => rpc.call('extensionsPort', undefined);
	port.start();
	// which run of the worker has this controller: its revive, on its way or
	// still to come, is not for it (a controller of an earlier build has no
	// such method and checks over the port instead)
	const helloPayload: { instance: string; portModules?: true } = {
		instance: INSTANCE,
	};
	if (modulesOnPort) helloPayload.portModules = true;
	rpc.call('hello', helloPayload).catch(() => {});

	const ref: ControllerRef = {
		directory,
		config,
		port,
		rpc,
		transport,
		server,
		pool,
		client,
		owner: client,
		serial: ++serials,
	};
	if (token !== undefined) ref.token = token;
	if (dropModules) ref.dropModules = dropModules;
	if (transportClients === true) ref.transportClients = true;
	// a slot's worker, or the hub's (whose documents of a site with a
	// slot leave for it too)
	if (slot || pooled) ref.slots = new Map<string, string>();
	if (slot) ref.slot = true;
	server.then((ready) => {
		ref.ready = ready;
		if (config.serviceWorkers !== false) ref.host = workerHost(ref, ready);
		if (config.serviceWorkerEventDelay)
			serviceWorkers.setEventDelay(config.serviceWorkerEventDelay);
	});
	controllers.set(directory, ref);
	seenCallPages.add(
		`${config.scope ?? config.directory}${assetName(config.assets, 'callPage')}`,
	);
	if (sealedFromHost(config.codec)) sealedScope = true;
	closed.delete(directory);
	if (registrationWaiters.size === 1) {
		const only = registrationWaiters.values().next().value;
		if (only) only();
	} else if (registrationWaiters.size > 1) {
		for (const wake of [...registrationWaiters]) wake();
	}
	// the controller's side of the port went away (it shook hands again over
	// a new channel; Chrome does not fire this when the tab itself goes, the
	// controller's close message covers that): forget it, unless the address
	// has already been taken over. Only this and the close message remove a ref
	port.addEventListener('close', () => forget(ref, 'Controller port closed'));

	server.then(
		() => rpc.call('ready', { build: BUILD }).catch(() => {}),
		(error) => console.error('Stomp: failed to create server', error),
	);
}

/**
 * What a controller does for the pages' emulated service workers
 * (docs/service-workers.md): it starts and stops their Workers, and its
 * server fetches their scripts and routes their navigations
 */
const SW_SCRIPT_INIT: RequestInit = {
	headers: { 'service-worker': 'script' },
};

function workerHost(ref: ControllerRef, ready: StompServer): WorkerHost {
	return {
		directory: ref.directory,
		start: (id, url, type) =>
			ref.rpc.call('startServiceWorker', { id, url, type }),
		stop: (id) => {
			ref.rpc.call('stopServiceWorker', { id }).catch(() => {});
		},
		scriptRoute: (version, scriptURL) =>
			ready.routeAs(`${SW_ROUTE}:${version}`, scriptURL),
		fetchScript: (url, clientId, bypassCache, imported) =>
			ready.router.route(
				new Request(
					ready.routeAs('binary', url),
					imported ? undefined : SW_SCRIPT_INIT,
				),
				{ clientId, bypassCache, internal: true },
			),
		routeDocument: (url) => ready.route(url),
		// a worker in a partition reads the jar as another site's
		jarCookies: async (url, partitionKey) =>
			forScript(
				await ready.cookies.get(
					url,
					partitionKey === undefined
						? {}
						: { partitionKey, site: 'cross-site' },
				),
			),
		fetchResource: (url, init, clientId) =>
			ready.router.route(
				new Request(ready.routeAs('binary', url), {
					method: init.method,
					headers: init.headers,
				}),
				// a background fetch's download is the page's CORS request
				{ clientId, internal: true, cors: true },
			),
		timeout: ref.config.serviceWorkerTimeout,
	};
}

// a page's emulated service worker hears the jar's changes its
// registration subscribed to (registration.cookies)
onJarChange(() => serviceWorkers.cookiesChanged());

serviceWorkers.setEnvironment({
	describe(url) {
		if (!url.startsWith(`${location.origin}/`)) return null;
		const ref = controllerFor(pathnameOf(url));
		const route = ref?.ready?.routeOf(url);
		if (!ref || !route) return null;
		try {
			const origin = originOf(route.url);
			return {
				url: route.url,
				origin,
				partition: routePartition(route.resource, origin, route.codec),
				resource: route.resource,
				directory: ref.directory,
			};
		} catch (error) {
			return null;
		}
	},
	async describeClient(client) {
		const direct = this.describe(client.url);
		if (direct) return direct;
		const bound = await boundClient(client.id, false);
		if (!bound) return null;
		const origin = bound.client.origin;
		let directory = '';
		try {
			if (client.url.startsWith(`${location.origin}/`)) {
				directory = controllerFor(pathnameOf(client.url))?.directory ?? '';
			}
		} catch {
			// ignore invalid client URL
		}
		if (!directory) {
			directory = latestHostController()?.directory ?? '';
		}
		return {
			url: bound.url ?? bound.client.href,
			origin,
			partition: partitionOf(origin, bound.top ?? origin, (host) =>
				getPublicSuffix(host, true),
			),
			resource: bound.top && bound.top !== origin ? 'html:nested' : 'html',
			directory,
		};
	},
	host(directory) {
		const own = directory ? controllers.get(directory)?.host : undefined;
		if (own) return own;
		return latestHostController()?.host;
	},
});

function latestHostController(): ControllerRef | undefined {
	let best: ControllerRef | undefined;
	for (const ref of controllers.values()) {
		if (ref.host && (!best || ref.serial > best.serial)) best = ref;
	}
	return best;
}

// every controller's contexts hear what the worker tells an extension's
// (storage changes), and the controllers what changed of the extensions
extensionRegistry.channels = () => [...controllers.keys()];
// the Web Store page's calls ask the user through the controller of the
// store's address, and fetch the icon and the package through its transport
webStore.prompt = async (directory, request) => {
	const ref = controllers.get(directory);
	return ref
		? ref.rpc.call('extensionPrompt', request).catch(() => 'cancel' as const)
		: 'cancel';
};
webStore.gesture = async (directory, client) => {
	const ref = controllers.get(directory);
	if (!ref) return false;
	try {
		return (await ref.rpc.call('extensionGesture', client)) === true;
	} catch (error) {
		// a controller from before the call: its dialog reads the click
		return null;
	}
};
webStore.fetch = async (directory, url) => {
	const ref = controllers.get(directory);
	if (!ref) throw new Error('no controller');
	const client = new BareCompatibleClient(ref.transport);
	for (let hops = 0; hops < 20; hops++) {
		const target = new URL(url);
		if (target.protocol !== 'https:' || target.username || target.password)
			break;
		const response = await client.fetch(url, { redirect: 'manual' });
		const location = response.headers.get('location');
		const status = response.status;
		if (
			(status !== 301 &&
				status !== 302 &&
				status !== 303 &&
				status !== 307 &&
				status !== 308) ||
			!location
		)
			return response;
		await response.body?.cancel().catch(() => {});
		try {
			url = new URL(location, url).href;
		} catch (error) {
			break;
		}
	}
	throw new Error('Invalid Web Store download URL');
};
extensionRegistry.onChange((change) => {
	if (typeof BroadcastChannel === 'undefined') return;
	let bus: BroadcastChannel | undefined;
	try {
		bus = new BroadcastChannel(`${EXTENSION_CHANGES}${scopePathname()}`);
		bus.postMessage(change);
	} catch (error) {
		// nobody to tell
	} finally {
		bus?.close();
	}
});

function controllerFor(pathname: string): ControllerRef | undefined {
	if (controllers.size === 0) return undefined;
	// Fast O(1) lookup by first directory segment under the scope (e.g. `/stomp/<id>/`).
	const scope = scopePathname();
	if (pathname.startsWith(scope)) {
		const slash = pathname.indexOf('/', scope.length);
		if (slash !== -1) {
			const direct = controllers.get(pathname.slice(0, slash + 1));
			if (direct) return direct;
		}
	}
	let match: ControllerRef | undefined;

	for (const ref of controllers.values())
		if (
			pathname.startsWith(ref.directory) &&
			(!match || ref.directory.length > match.directory.length)
		)
			match = ref;

	return match;
}

/**
 * Whether the tab that registered `ref` is fully active right now. The
 * clients list leaves out a tab in the back/forward cache or prerendering,
 * whose port still works and which may come back, so a miss only decides
 * the document request at hand (an orphan answer), never the ref's fate;
 * a controller that registered without a client is trusted.
 */
async function alive(ref: ControllerRef): Promise<boolean> {
	if (!ref.client) return true;
	return (await self.clients.get(ref.client)) !== undefined;
}

/** the newest of `refs` whose tab is fully active, else undefined */
async function newestAlive(
	refs: ControllerRef[],
): Promise<ControllerRef | undefined> {
	for (const ref of refs) if (await alive(ref)) return ref;
	return undefined;
}

/**
 * Drop a controller: its calls and its transport's fail at once, and its
 * address is free (unless a later registration already took it over).
 */
function forget(ref: ControllerRef, reason: string) {
	// a registration a later one took over has no say in the address's
	// emulated service workers any more
	if (controllers.get(ref.directory) === ref) {
		serviceWorkers.dropHost(ref.directory);
		controllers.delete(ref.directory);
		remoteBlockers.delete(ref.directory);
		remoteExtensions.delete(ref.directory);
	}
	try {
		ref.rpc.abort(reason);
	} catch {
		// rpc already aborted
	}
	try {
		ref.transport.close(reason);
	} catch {
		// transport already closed
	}
	try {
		ref.pool?.close();
	} catch {
		// pool already closed
	}
	try {
		ref.dropModules?.();
	} catch {
		// modules listener already dropped
	}
	try {
		ref.port.close();
	} catch {
		// controller port already closed
	}
}

/**
 * The controllers whose tab said it is going (CONTROLLER_CLOSE), by
 * address, for CLOSED_MS. Chrome runs the host page's pagehide before its
 * frames', so what a proxied document asks as it unloads comes after the
 * close: a page's storage read in its pagehide (Twitch's) found no
 * controller, went to the host's server and spun to the bridge's 10 s limit,
 * on the renderer the reloaded host page needed to commit (a reload, a hard
 * one most often, waited 10 s with nothing on screen), and its writes there
 * were lost. A document's request at such an address is still answered by
 * its controller's server, whose transport is closed: what needs the
 * network fails at once. A navigation to it is an orphan's, as before.
 */
const closed = new Map<string, ControllerRef>();
const CLOSED_MS = 15000;

function closeController(ref: ControllerRef) {
	forget(ref, 'Controller closed');
	closed.set(ref.directory, ref);
	setTimeout(() => {
		if (closed.get(ref.directory) === ref) closed.delete(ref.directory);
	}, CLOSED_MS);
}

/** the closed controller that still answers a document's `request` at `pathname` (closed) */
function closedFor(
	request: Request,
	pathname: string,
): ControllerRef | undefined {
	if (request.mode === 'navigate') return undefined;
	for (const ref of closed.values())
		if (pathname.startsWith(ref.directory)) return ref;
	return undefined;
}

/** the longest a registration being let go keeps a request in flight waiting before it closes */
const DRAIN_MS = 60000;

/**
 * Let go of a registration its own controller replaced with a new channel:
 * the requests and calls in flight on it get their answers there (a
 * navigation, a long poll, a permission prompt), and once nothing waits on
 * it, or after DRAIN_MS, it is forgotten. It used to be forgotten at once,
 * which failed all of them: the page's fetches, and a navigation as the
 * host's error page (502, "Controller replaced").
 */
function drainController(ref: ControllerRef) {
	if (ref.draining) return;
	ref.draining = true;
	const sleep = (ms: number) =>
		new Promise<void>((wake) => setTimeout(wake, ms));
	void (async () => {
		let drainTimer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all([ref.transport.settled(), ref.rpc.settled()]),
			new Promise<void>((wake) => {
				drainTimer = setTimeout(wake, DRAIN_MS);
			}),
		]).finally(() => clearTimeout(drainTimer));
		// told by the controller over the old channel (`retire`) before its
		// new handshake reached this worker, or with no new handshake here
		// at all (it went to the worker that replaced this one): the address
		// stays served a moment longer, never an orphan in between
		if (controllers.get(ref.directory) === ref) await sleep(RETIRE_GRACE_MS);
		forget(ref, CONTROLLER_RETIRED);
	})();
}
/** how long a registration that is let go keeps its address when no new handshake took it */
const RETIRE_GRACE_MS = 5000;

/** a page API call's sender: a document routed under `ref`'s address, by its real URL */
async function serviceWorkerSender(
	source: Client,
	ref: ControllerRef | undefined,
): Promise<{ url: string; origin: string; partition: string } | null> {
	if (!ref?.ready) return null;
	if (source.url.startsWith(`${location.origin}${ref.directory}`)) {
		const route = ref.ready.routeOf(source.url);
		if (!route || !route.resource.startsWith('html')) return null;
		try {
			const origin = originOf(route.url);
			return {
				url: route.url,
				origin,
				partition: routePartition(route.resource, origin, route.codec),
			};
		} catch (error) {
			return null;
		}
	}
	// Dialing-mode call page (just-call-stomp), srcdoc, or empty client URL:
	// resolve its real URL and top site from bindCalled/srcdocVouches.
	const bound = await boundClient(source.id, true);
	if (!bound) return null;
	const origin = bound.client.origin;
	return {
		url: bound.url ?? bound.client.href,
		origin,
		partition: partitionOf(origin, bound.top ?? origin, (host) =>
			getPublicSuffix(host, true),
		),
	};
}

/**
 * The storage partition of a client of `origin` routed as `kind`: what its
 * route names (a nested document's top, a partitioned worker's), or for an
 * emulated service worker its registration's
 */
function routePartition(
	kind: string,
	origin: string,
	codec: GenericCodec,
): string {
	if (kind.startsWith('sw:'))
		return serviceWorkers.versionPartition(kind.slice(3));
	return kindPartition(
		kind,
		origin,
		(host) => getPublicSuffix(host, true),
		codec,
	);
}

/** split a path under `scope` into its first segment and non-empty rest */
const splitSegment = (
	pathname: string,
	scopeLen: number,
): [string, string] | null => {
	const slash = pathname.indexOf('/', scopeLen);
	if (slash <= scopeLen || slash >= pathname.length - 1) return null;
	return [pathname.slice(scopeLen, slash), pathname.slice(slash + 1)];
};
/** the segment an address adds to its scope: a controller id */
const isControllerId = (id: string): boolean => {
	const len = id.length;
	if (len === 0 || len > 32) return false;
	for (let i = 0; i < len; i++) {
		const c = id.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 45
		)
			continue;
		return false;
	}
	return true;
};

/** the ready controllers of a scope, newest first */
function scopeControllers(scope: string): ControllerRef[] {
	const out: ControllerRef[] = [];
	for (const ref of controllers.values()) {
		if (ref.config.scope === scope && ref.ready) out.push(ref);
	}
	if (out.length > 1) {
		let asc = true;
		let desc = true;
		let prev = out[0].serial;
		for (let i = 1; i < out.length; i++) {
			const cur = out[i].serial;
			if (cur > prev) desc = false;
			else if (cur < prev) asc = false;
			if (!asc && !desc) break;
			prev = cur;
		}
		if (!desc) {
			if (asc) out.reverse();
			else out.sort((a, b) => b.serial - a.serial);
		}
	}
	return out;
}

/** a routed URL whose address names no live controller, under a scope that has some */
interface Orphan {
	/** the gone controller's address; the scope itself for a URL of the shape before addresses */
	directory: string;
	/** the route under the address (`html/...`) */
	rest: string;
	/** the scope's live controllers that would route `rest`, newest first */
	candidates: ControllerRef[];
	/** a URL from before addresses (`/stomp/html/...`): no codec to match, the newest controller takes it */
	legacy?: boolean;
}

/**
 * A routed URL under a scope with live controllers, at an address that is
 * none of theirs (or is `except`'s, whose tab is not active right now): the
 * address of a controller that is gone (a closed tab, a history entry or a
 * link from one). A URL of the shape before addresses, `/stomp/html/...`,
 * is an orphan of the scope itself. Null for anything else under the scope,
 * such as its assets or the host's own files, which no controller would
 * route.
 */
function orphanOf(pathname: string, except?: ControllerRef): Orphan | null {
	const scopes: string[] = [];
	for (const ref of controllers.values()) {
		const scope = ref.config.scope;
		if (!scopes.includes(scope)) scopes.push(scope);
	}
	if (scopes.length > 1) {
		let sorted = true;
		let prev = scopes[0].length;
		for (let i = 1; i < scopes.length; i++) {
			const cur = scopes[i].length;
			if (cur > prev) {
				sorted = false;
				break;
			}
			prev = cur;
		}
		if (!sorted) scopes.sort((a, b) => b.length - a.length);
	}
	for (const scope of scopes) {
		if (!pathname.startsWith(scope)) continue;
		const match = splitSegment(pathname, scope.length);
		if (!match) continue;
		const [id, rest] = match;
		const all = scopeControllers(scope);
		const routes = (ref: ControllerRef, path: string) =>
			ref.ready!.router.willRoute(`${location.origin}${ref.directory}${path}`);
		if (isControllerId(id)) {
			const candidates: ControllerRef[] = [];
			for (let i = 0; i < all.length; i++) {
				const ref = all[i];
				if (ref !== except && routes(ref, rest)) candidates.push(ref);
			}
			if (candidates.length)
				return { directory: `${scope}${id}/`, rest, candidates };
		}
		const legacyRest = `${id}/${rest}`;
		const legacy: ControllerRef[] = [];
		for (let i = 0; i < all.length; i++) {
			const ref = all[i];
			if (ref !== except && routes(ref, legacyRest)) legacy.push(ref);
		}
		if (legacy.length)
			return {
				directory: scope,
				rest: legacyRest,
				candidates: legacy,
				legacy: true,
			};
	}
	return null;
}

/**
 * The newest live controller of the scope with the gone controller's codec
 * takes the request: a redirect to the same route at its address, so the
 * document and everything it loads run under a live address. Without one
 * (the codec is another, or this worker never served the address) the
 * host's error page answers with kind `controller`. A URL from before
 * addresses names no controller to match a codec against: the newest takes
 * it (a host has one codec in practice; another fails on decode as any bad
 * URL does).
 */
async function answerOrphan(
	request: Request,
	{ directory, rest, candidates, legacy }: Orphan,
): Promise<Response> {
	const codec = legacy ? undefined : await addressCodec(directory);
	// a controller still in the table whose tab is gone or parked cannot take
	// anything (and would send the request round in circles)
	let matching = candidates;
	if (!legacy) {
		if (!codec) {
			matching = [];
		} else {
			matching = [];
			for (let i = 0; i < candidates.length; i++) {
				const ref = candidates[i];
				if (ref.config.codec === codec) matching.push(ref);
			}
		}
	}
	const taker = await newestAlive(matching);
	if (taker) {
		const url = new URL(request.url);
		url.pathname = `${taker.directory}${rest}`;
		return Response.redirect(url.href, 307);
	}
	const page = (await newestAlive(candidates)) ?? candidates[0];
	return orphanError(request, page.config, directory, codec);
}

/**
 * No live controller can take an address: 410 when this worker knows whose
 * it was (its codec is `codec`), 404 when it never served it. A document
 * gets the host's error page (`config.errorPage`) with kind `controller`.
 */
async function orphanError(
	request: Request,
	config: Config,
	directory: string,
	codec: ConfigCodec | undefined,
): Promise<Response> {
	const message = codec
		? `Stomp: the controller at ${directory} is gone and no live controller uses its codec (${codec})`
		: `Stomp: no controller is registered at ${directory}`;
	console.warn(message);
	const status = codec ? 410 : 404;
	if (!isDocumentDestination(request.destination))
		return new Response(null, { status });
	return (
		(await hostErrorPage(config, {
			url: request.url,
			status,
			error: message,
			kind: 'controller',
		})) ??
		new Response(
			`<!doctype html><title>${status}</title><h1>${status}</h1><p>${escapeHTML(message)}</p>`,
			{
				status,
				headers: { 'content-type': 'text/html; charset=utf-8' },
			},
		)
	);
}

/** the address (`directory`) a page's message names, if it names one */
function addressNamed(data: Record<string, unknown>): string | null {
	const hasOwn = Object.prototype.hasOwnProperty;
	for (const key in data) {
		if (!hasOwn.call(data, key)) continue;
		const value = data[key];
		const directory =
			typeof value === 'object' && value !== null
				? (value as { directory?: unknown }).directory
				: undefined;
		if (typeof directory === 'string') return directory;
	}
	return null;
}

self.addEventListener('message', (event: ExtendableMessageEvent) => {
	const { data } = event;
	if (typeof data !== 'object' || data === null) return;
	// In the revive window a page's message for an address whose controller
	// has not registered yet waits for it, as a request does: a worker the
	// browser stopped and a page's message started again knows no controller,
	// and what it dropped then never came (the transport port of the first
	// WebSocket a page opens after sitting idle, an inline document, a
	// blob: URL). A controller's own messages are for now
	const address =
		CONTROLLER_INIT in data ||
		CONTROLLER_CLOSE in data ||
		CONTROLLER_CLIENT in data
			? null
			: addressNamed(data as Record<string, unknown>);
	if (
		address !== null &&
		!controllers.has(address) &&
		Date.now() - reviveFrom < REVIVE_HOLD_MS
	) {
		event.waitUntil(
			registered(() => controllers.has(address)).then(() =>
				handleMessage(event),
			),
		);
		return;
	}
	handleMessage(event);
});

function handleMessage(event: ExtendableMessageEvent) {
	const data = event.data as Record<string, any>;

	const sender = event.source instanceof Client ? event.source.id : undefined;

	if (CONTROLLER_INIT in data) {
		registerController(data[CONTROLLER_INIT], [...event.ports], sender);
	} else if (INLINE_DOCUMENT in data) {
		// only from a document of that controller (its routed URL under the
		// address), with a well-formed token and bounded markup
		const message = data[INLINE_DOCUMENT] as InlineDocumentMessage;
		const source =
			event.source instanceof Client ? event.source.url : undefined;
		const ref =
			message && typeof message.directory === 'string'
				? controllers.get(message.directory)
				: undefined;
		if (
			!ref ||
			!source?.startsWith(`${location.origin}${message.directory}`) ||
			typeof message.token !== 'string' ||
			!isInlineToken(message.token) ||
			typeof message.markup !== 'string' ||
			message.markup.length > INLINE_MAX ||
			typeof message.url !== 'string' ||
			// a Blob, or a blob: URL of this origin (read here, never fetched
			// elsewhere)
			(message.blob !== undefined &&
				!(message.blob instanceof Blob) &&
				!(
					typeof message.blob === 'string' &&
					message.blob.length <= 512 &&
					message.blob.startsWith(`blob:${location.origin}/`)
				))
		)
			return;
		// its partition is its creator's, read from the creator's route
		// (never from the message, but for a first-party creator's `^`,
		// LoadGrantMessage)
		const route = ref.ready?.routeOf(source);
		let partition = '';
		try {
			if (route) {
				const origin = originOf(route.url);
				partition = routePartition(route.resource, origin, route.codec);
				if (message.cross === true && partition === '')
					partition = `^${schemefulSite(origin, publicSuffix)}`;
			}
		} catch (error) {
			// not a URL: first-party
		}
		const inlineEntry: Parameters<typeof putInline>[1] = {
			directory: message.directory,
			markup: message.markup,
			url: message.url,
		};
		if (message.blob) {
			inlineEntry.blob = message.blob;
			inlineEntry.client = (event.source as Client).id;
			if (message.isolated === true) inlineEntry.isolated = true;
		}
		// (its creator is in the cluster the proxy's Document-Isolation-Policy
		// isolates: so is it)
		if (apartClient((event.source as Client).id)) inlineEntry.apart = true;
		if (partition) inlineEntry.partition = partition;
		putInline(message.token, inlineEntry);
	} else if (LOAD_CHANNEL in data) {
		// a window's load channel (loadGrants.ts): from a routed document
		// of that controller. The first one a client opens when this worker
		// served its document (its inject ran before anything of the
		// page's), else the one that answers the worker's challenge
		const message = data[LOAD_CHANNEL] as LoadChannelMessage;
		const source = event.source instanceof Client ? event.source : null;
		const [port] = event.ports;
		if (
			!port ||
			!message ||
			typeof message.directory !== 'string' ||
			!controllers.has(message.directory) ||
			!source ||
			source.type !== 'window' ||
			!source.url.startsWith(`${location.origin}${message.directory}`)
		) {
			port?.close();
			return;
		}
		openLoadChannel(source.id, port, message.answer);
	} else if (SRCDOC_VOUCH in data) {
		// from a routed document of that controller: the srcdoc document
		// under it is of its real origin and partition, read from its own
		// route (an inline document's from what the worker recorded when it
		// served it: its route names its referrer, and a data: document is of
		// no origin a srcdoc document under it could be bound as)
		const message = data[SRCDOC_VOUCH] as SrcdocMessage;
		const source =
			event.source instanceof Client ? event.source.url : undefined;
		if (
			!message ||
			typeof message.directory !== 'string' ||
			typeof message.token !== 'string' ||
			!isInlineToken(message.token) ||
			!source?.startsWith(`${location.origin}${message.directory}`)
		)
			return;
		const ready = controllers.get(message.directory)?.ready;
		const route = ready?.routeOf(source);
		if (!ready || !route) return;
		const inline = source.startsWith(
			`${location.origin}${message.directory}inline:`,
		);
		event.waitUntil(
			(async () => {
				try {
					const realUrl = inline ? '' : ready.realURL(source);
					const origin = inline
						? (await knownOriginOf(source))?.origin
						: (fastCanonicalOrigin(realUrl) ?? new URL(realUrl).origin);
					if (!origin || origin === 'null') return;
					vouch(message.token, {
						origin,
						top: inline
							? await knownTopSiteOf(source)
							: partitionSite(
									routePartition(route.resource, origin, route.codec),
								),
					});
				} catch (error) {
					// not a URL: no vouch
				}
			})(),
		);
	} else if (BLOB_MINTED in data) {
		// from a routed or dialed document of that controller, for a blob: URL
		// of this origin; the origin recorded is the document's own real one,
		// never one the message names
		const message = data[BLOB_MINTED] as BlobMintedMessage;
		const source =
			event.source instanceof Client ? event.source.url : undefined;
		if (
			!message ||
			typeof message.directory !== 'string' ||
			typeof message.url !== 'string' ||
			message.url.length > 512 ||
			!message.url.startsWith(`blob:${location.origin}/`) ||
			!source ||
			!(
				source.startsWith(`${location.origin}${message.directory}`) ||
				isCallPage(source)
			)
		)
			return;
		const ready = controllers.get(message.directory)?.ready;
		if (!ready) return;
		if (isCallPage(source)) {
			// a dialed document (./called.ts): its client's URL is the call
			// page, which names no origin, and the worker bound the client to
			// its call's origin. Unrecorded, the worker started from the URL
			// was of no known origin: every CORS request it made to its own
			// site was refused (Cloudflare's challenge, whose worker's private
			// access token probe got a network error instead of its 401)
			const minter = (event.source as Client).id;
			event.waitUntil(
				boundClient(minter, true).then((bound) => {
					if (bound && bound.client.origin !== 'null')
						recordBlobOrigin(
							message.url,
							bound.client.origin,
							minter,
							bound.top,
						);
				}),
			);
			return;
		}
		const real = ready.realURL(source);
		if (real === source) return;
		try {
			const origin = originOf(real);
			// and its partition, from its route: the worker started from it
			// is in it too
			const route = ready.routeOf(source);
			const partition = route
				? routePartition(route.resource, origin, route.codec)
				: null;
			recordBlobOrigin(
				message.url,
				origin,
				(event.source as Client).id,
				// (one a document the client's realm made minted, in the
				// partition a load grant's `^` names: only from a first-party one)
				message.cross === true && partition === ''
					? schemefulSite(origin, publicSuffix)
					: partition === null
						? null
						: partitionSite(partition),
			);
		} catch (error) {
			// not a URL: nothing to record
		}
	} else if (NAVIGATION_HINT in data) {
		// as BLOB_MINTED: from a routed document of that controller; the
		// initiator is the document's own origin, the hint is keyed by the
		// destination's real URL
		const message = data[NAVIGATION_HINT] as NavigationHintMessage;
		const source =
			event.source instanceof Client ? event.source.url : undefined;
		if (
			!message ||
			typeof message.directory !== 'string' ||
			typeof message.url !== 'string' ||
			message.url.length > 16384 ||
			!source?.startsWith(`${location.origin}${message.directory}`)
		)
			return;
		const ready = controllers.get(message.directory)?.ready;
		if (!ready) return;
		const real = ready.realURL(source);
		if (real === source) return;
		const targetRaw = ready.realURL(message.url);
		if (!targetRaw || targetRaw.indexOf(':') === -1) return;
		try {
			// the page's view of the destination is the real URL (the inject's
			// readback); a routed one is decoded to it
			const target = new URL(targetRaw);
			if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
			const csp =
				message.coopOnly !== true &&
				message.csp &&
				Array.isArray(message.csp.policies) &&
				message.csp.policies.length <= 32 &&
				JSON.stringify(message.csp).length <= 65536
					? message.csp
					: undefined;
			// a top-level navigation's opener policy facts (src/coop.ts)
			const coop = message.coop;
			const opener: OpenerFacts | undefined =
				Array.isArray(coop) &&
				coop.length === 4 &&
				typeof coop[0] === 'boolean' &&
				typeof coop[1] === 'string' &&
				coop[1].length <= 2048 &&
				typeof coop[2] === 'string' &&
				coop[2].length <= 2048 &&
				typeof coop[3] === 'string' &&
				coop[3].length <= 2048
					? (coop as OpenerFacts)
					: undefined;
			if (csp || opener) {
				const rawPolicies = csp?.policies ?? [];
				const isHopPolicy = (policy: unknown): policy is HopPolicy => {
					if (
						!Array.isArray(policy) ||
						typeof policy[0] !== 'string' ||
						!Array.isArray(policy[1]) ||
						(policy[2] !== 'enforce' && policy[2] !== 'report') ||
						typeof policy[3] !== 'string'
					)
						return false;
					const sources = policy[1];
					for (let si = 0; si < sources.length; si++) {
						if (typeof sources[si] !== 'string') return false;
					}
					return true;
				};
				let allValid = true;
				for (let i = 0; i < rawPolicies.length; i++) {
					if (!isHopPolicy(rawPolicies[i])) {
						allValid = false;
						break;
					}
				}
				const checkedPolicies = allValid
					? (rawPolicies as HopPolicy[])
					: rawPolicies.filter(isHopPolicy);
				recordNavigationChain(
					target.href,
					checkedPolicies,
					Array.isArray(csp?.ancestors) &&
						csp.ancestors.every((origin) => typeof origin === 'string')
						? csp.ancestors
						: undefined,
					(event.source as Client).id,
					csp?.parent === true,
					typeof csp?.required === 'string' && csp.required.length <= 4096
						? csp.required
						: undefined,
					opener,
				);
			}
			// carried by another site's document: the window's facts only
			if (message.coopOnly === true) return;
			const hint: Parameters<typeof recordNavigationHint>[1] = {
				origin: originOf(real),
				activated: message.activated === true,
				directory: message.directory,
				nested: typeof message.nested === 'string' ? message.nested : false,
				own: message.own !== false,
				client: (event.source as Client).id,
			};
			if (typeof message.allow === 'string' && message.allow.length <= 4096)
				hint.allow = message.allow;
			if (message.opens === true) hint.opens = true;
			// a frame's src the document set carries the frame's ancestors,
			// and not as the frame's own navigation (`parent`) does
			if (csp && Array.isArray(csp.ancestors) && csp.parent !== true)
				hint.framing = true;
			recordNavigationHint(target.href, hint);
		} catch (error) {
			// not a URL: nothing to record
		}
	} else if (PERMISSION in data) {
		// from a routed document of that controller: its site is the proxied
		// top's real origin, read from its own routed URL (a frame's route
		// names its top), and its policy is the one the worker recorded
		const message = data[PERMISSION] as PermissionMessage;
		const [reply] = event.ports;
		const source = event.source instanceof Client ? event.source : null;
		const ref =
			message && typeof message.directory === 'string'
				? controllers.get(message.directory)
				: undefined;
		const ready = ref?.ready;
		if (!reply || !ref || !ready || !source) {
			try {
				reply?.postMessage(null);
			} catch {
				// reply port closed or detached
			}
			return;
		}
		const name = 'name' in message ? String(message.name) : '';
		const work = (async () => {
			let real: string;
			let site: string;
			if (source.url.startsWith(`${location.origin}${ref.directory}`)) {
				real = ready.realURL(source.url);
				try {
					site =
						nestedTopOf(pathnameOf(source.url), ref.directory, ready.codec) ??
						originOf(real);
				} catch (error) {
					return null;
				}
			} else {
				// Dialing-mode call page (just-call-stomp): its URL is the call
				// page's, not a route under ref.directory; the worker bound its
				// real origin and top site via bindCalled/srcdocVouches.
				const bound = await boundClient(source.id, true);
				if (!bound) return null;
				real = bound.client.href;
				site = bound.top ?? bound.client.origin;
			}
			if (message.op === 'states')
				return documentStates(site, hintsDocument(source.id, source.url));
			// the document's own origin, not its top's: an origin's ids are
			// the same in any top-level site
			if (message.op === 'deviceSalt') return deviceSalt(originOf(real));
			// the controller's document asks the browser (mediaVerdict.ts); no
			// answer in time is no verdict
			if (message.op === 'media') {
				let mediaTimer: ReturnType<typeof setTimeout> | undefined;
				const clearMediaTimer = () => clearTimeout(mediaTimer);
				const mediaCall = ref.rpc.call('mediaVerdict', message.constraints);
				mediaCall.then(clearMediaTimer, clearMediaTimer);
				return Promise.race([
					mediaCall,
					new Promise<null>((resolve) => {
						mediaTimer = setTimeout(() => resolve(null), 6000);
					}),
				]);
			}
			// FedCM (src/server/identityStates.ts): the document's own origin
			// is the relying party, under its top
			if (
				message.op === 'identity' ||
				message.op === 'identityDone' ||
				message.op === 'identityChooser'
			) {
				const rp = originOf(real);
				const idp = String(message.idp);
				if (message.op === 'identity')
					return identityState(site, rp, idp, ref.config.fedcmTesting === true);
				if (message.op === 'identityDone')
					return identityDone(site, rp, message);
				// the host's page draws the chooser over the document's frame;
				// a message on the port tells it the request ended: its signal
				// aborted, or the document went (it says so on its pagehide:
				// Chrome 157 fires no close event for a port closed, nor for
				// one whose document went)
				const gone = new MessageChannel();
				reply.addEventListener('close', () => {
					try {
						gone.port1.close();
					} catch {
						// chooser port already closed
					}
				});
				reply.addEventListener('message', () => {
					try {
						gone.port1.postMessage(null);
					} catch {
						// chooser port already closed
					}
				});
				reply.start();
				const name = (origin: string) => {
					try {
						return new URL(origin).host;
					} catch (error) {
						return origin;
					}
				};
				return ref.rpc.call(
					'identityChooser',
					{
						request: {
							client: source.id,
							site: name(site),
							idp: name(idp),
							accounts: (Array.isArray(message.accounts)
								? message.accounts.slice(0, 64)
								: []
							).map((account) => {
								const text = (value: unknown) =>
									typeof value === 'string' ? value.slice(0, 1024) : '';
								const link = (value: unknown) => {
									try {
										const url = new URL(text(value));
										return url.protocol === 'http:' || url.protocol === 'https:'
											? url.href
											: undefined;
									} catch (error) {
										return undefined;
									}
								};
								return {
									name: text(account?.name),
									email: text(account?.email),
									signUp: account?.signUp === true,
									privacyPolicy: link(account?.privacyPolicy),
									termsOfService: link(account?.termsOfService),
								};
							}),
						},
						port: gone.port2,
					},
					[gone.port2],
				);
			}
			const devices = deviceOp(site, message);
			if (devices) return devices;
			if (!isSimulatedPermission(name)) return null;
			if (message.op === 'request')
				return decide(
					site,
					name,
					message.real === 'granted' || message.real === 'denied'
						? message.real
						: 'prompt',
					() =>
						ref.rpc.call('permission', {
							origin: site,
							permission: name,
							client: source.id,
						}),
				);
			if (message.op === 'result')
				await settle(
					site,
					name,
					String(message.token),
					message.state === 'granted' || message.state === 'denied'
						? message.state
						: 'prompt',
				);
			return null;
		})();
		event.waitUntil(
			work.then(
				(value) => {
					try {
						reply.postMessage(value);
					} catch {
						// reply port closed before work settled
					}
				},
				() => {
					try {
						reply.postMessage(null);
					} catch {
						// reply port closed before work settled
					}
				},
			),
		);
	} else if (PASSKEY in data) {
		// from a routed document of that controller, whose host asks the
		// user about passkeys: who asks is read from the sender
		// (src/server/passkeys.ts), never from the message
		const message = data[PASSKEY] as PasskeyMessage;
		const [reply] = event.ports;
		const source = event.source instanceof Client ? event.source : null;
		const ref =
			message && typeof message.directory === 'string'
				? controllers.get(message.directory)
				: undefined;
		const ready = ref?.ready;
		if (
			!reply ||
			!ref ||
			!ready ||
			!ref.config.passkeys ||
			!source?.url.startsWith(`${location.origin}${ref.directory}`)
		) {
			// nobody to ask: the port closes, and the page's request ends
			reply?.close();
			return;
		}
		const real = ready.realURL(source.url);
		const work = (async () => {
			const top =
				nestedTopOf(pathnameOf(source.url), ref.directory, ready.codec) ??
				originOf(real);
			const ceremony = await passkeyCeremony(
				message,
				real,
				top,
				hintsDocument(source.id, source.url),
				source.id,
				ref.transport,
				ref.config.userAgent,
			);
			if ('error' in ceremony || !('type' in ceremony)) {
				try {
					reply.postMessage(ceremony);
				} catch {
					// reply port closed or detached
				}
				return;
			}
			// this worker makes and signs; the host only asks the user, and
			// the event lives until it is asked: the user may take minutes,
			// which the controller's keepalive covers
			await runCeremony(
				{
					config: ref.config.passkeys!,
					prompt: (request, cancel) =>
						ref.rpc.call('passkeyPrompt', { request, port: cancel }, [cancel]),
					// Chrome asks whether the tab is in front, not the frame: a
					// frame that is not focused itself asks while the focus is
					// in its top's document or another frame under that top
					focused: async () => {
						const windows = await self.clients.matchAll({ type: 'window' });
						const here = windows.some((client) => {
							if (
								!(client instanceof WindowClient) ||
								!client.focused ||
								!client.url.startsWith(`${location.origin}${ref.directory}`)
							)
								return false;
							if (client.id === source.id) return true;
							try {
								const clientUrl = client.url;
								const pathStart = location.origin.length;
								let pathEnd = clientUrl.length;
								const q = clientUrl.indexOf('?', pathStart);
								if (q !== -1 && q < pathEnd) pathEnd = q;
								const h = clientUrl.indexOf('#', pathStart);
								if (h !== -1 && h < pathEnd) pathEnd = h;
								const pathname = clientUrl.slice(pathStart, pathEnd);
								const nested = nestedTopOf(
									pathname,
									ref.directory,
									ready.codec,
								);
								if (nested !== null) return nested === top;
								const realUrl = ready.realURL(clientUrl);
								return (
									(fastCanonicalOrigin(realUrl) ?? new URL(realUrl).origin) ===
									top
								);
							} catch (error) {
								return false;
							}
						});
						// the site pool: its top may be a document of another slot,
						// which is no client of this worker; the hub knows where
						// the focus is in the host's page
						return (
							here ||
							(!!ref.config.sites &&
								(await ref.rpc
									.call('passkeyFocused', source.id)
									.catch(() => false)) === true)
						);
					},
				},
				ceremony,
				reply,
			);
		})();
		event.waitUntil(work.catch(() => reply.close()));
	} else if (CLIENT_HINTS in data) {
		// from a client of that controller: a routed document files its own
		// view under its own client id; any other client (the controller's
		// page) adds only what every window shares
		const message = data[CLIENT_HINTS] as ClientHintsReport;
		const source = event.source instanceof Client ? event.source : null;
		if (
			!message ||
			typeof message.directory !== 'string' ||
			!controllers.has(message.directory) ||
			!source
		)
			return;
		const routed = source.url.startsWith(
			`${location.origin}${message.directory}`,
		);
		recordClientHintsReport(
			message.directory,
			routed ? source.id : undefined,
			message,
		);
	} else if (SW_API in data) {
		// a page's navigator.serviceWorker: from a routed document of that
		// controller, whose site the worker reads from its own routed URL
		const message = data[SW_API] as ServiceWorkerApiMessage;
		const [reply, ...ports] = event.ports;
		const source = event.source instanceof Client ? event.source : null;
		const answer = (value: ApiReply) => {
			try {
				reply?.postMessage(value);
			} catch (error) {
				try {
					reply?.postMessage({
						error: { name: 'DataCloneError', message: String(error) },
					});
				} catch {
					// reply port already closed or detached
				}
			}
		};
		const ref =
			message && typeof message.directory === 'string'
				? controllers.get(message.directory)
				: undefined;
		if (!reply || !ref?.host || !source) {
			answer({
				error: {
					name: 'InvalidStateError',
					message: 'The document is in an invalid state.',
				},
			});
			return;
		}
		event.waitUntil(
			(async () => {
				const described = await serviceWorkerSender(source, ref);
				if (!described) {
					answer({
						error: {
							name: 'InvalidStateError',
							message: 'The document is in an invalid state.',
						},
					});
					return;
				}
				await serviceWorkers
					.api(
						{ clientId: source.id, ...described, directory: ref.directory },
						String(message.method),
						(message.args ?? {}) as Record<string, unknown>,
						ports,
						(promise) => event.waitUntil(promise),
					)
					.then(
						(value) => answer({ value }),
						(error) =>
							answer({
								error:
									error instanceof ApiError
										? error.info
										: { name: 'TypeError', message: String(error) },
							}),
					)
					.finally(() => serviceWorkers.sweep());
			})(),
		);
	} else if (LEGACY_FS_CLEARED in data) {
		legacyFileSystemCleared(data[LEGACY_FS_CLEARED]);
	} else if (ABORT_REQUEST in data) {
		abortRequest((data as Record<string, unknown>)[ABORT_REQUEST]);
	} else if (IMAGES_SEEN in data) {
		imagesSeen((data as Record<string, unknown>)[IMAGES_SEEN]);
	} else if (HARD_LOADED in data) {
		if (sender) hardLoadEnded(sender);
	} else if (CONTROLLER_CLOSE in data) {
		// only the tab that registered the controller may close it (a proxied
		// page is a client too, and must not be able to kill its host's)
		const { directory } = data[CONTROLLER_CLOSE] as ControllerCloseMessage;
		const ref = controllers.get(directory);
		if (ref && ref.owner === sender) closeController(ref);
	} else if (QUICK_LOAD_MSG in data) {
		const message = data[QUICK_LOAD_MSG] as {
			directory?: unknown;
			enabled?: unknown;
		};
		if (
			!message ||
			typeof message.directory !== 'string' ||
			typeof message.enabled !== 'boolean'
		)
			return;
		const ref = controllers.get(message.directory);
		if (ref && ref.owner === sender) {
			swEdgeBundle.setReadyState(message.enabled);
		}
	} else if (BLOCKER_SERVE in data) {
		// the hub of a site pool: from the registering tab
		// only, a port on which a slot's worker asks this worker's engine
		const { directory } = data[BLOCKER_SERVE] as BlockerServeMessage;
		const [port] = event.ports;
		const ref = controllers.get(directory);
		if (!port) return;
		if (!ref || ref.owner !== sender) {
			port.close();
			return;
		}
		serveBlocker(port, () => {
			const blocker = controllers.get(directory)?.ready?.blocker;
			return blocker instanceof Blocker ? blocker : undefined;
		});
	} else if (EXTENSIONS_SERVE in data) {
		// the same for the extensions a slot's documents run: from the
		// registering tab only
		const { directory } = data[EXTENSIONS_SERVE] as ExtensionsServeMessage;
		const [port] = event.ports;
		const ref = controllers.get(directory);
		if (!port) return;
		if (!ref || ref.owner !== sender) {
			port.close();
			return;
		}
		serveExtensions(
			port,
			async () => (await controllers.get(directory)?.server)?.extensionsServe,
		);
	} else if (CONTROLLER_MODULES in data) {
		// the modules compiled after the handshake: from the registering tab
		// only, as for every other message that acts on a controller
		const { directory, modules } = data[
			CONTROLLER_MODULES
		] as ControllerModulesMessage;
		const ref = controllers.get(directory);
		if (ref && ref.owner === sender) {
			heardBlockerBytes(modules);
			void adoptModules(modules);
		}
	} else if (CONTROLLER_CLIENT in data) {
		const { directory, client } = data[
			CONTROLLER_CLIENT
		] as ControllerClientMessage;
		// only the registering tab may re-point its own activity check (a
		// proxied page could otherwise orphan its host's address, or make
		// itself the client the close guard trusts)
		const ref = controllers.get(directory);
		if (ref && ref.owner === sender)
			ref.client = typeof client === 'string' ? client : sender;
	} else if (INIT_REMOTE_TRANSPORT in data) {
		const { directory, worker } = data[
			INIT_REMOTE_TRANSPORT
		] as InitRemoteTransportMessage;
		const ref = controllers.get(directory);
		if (sender && typeof worker === 'string' && worker.startsWith('blob:'))
			noteBlobWorker(worker, sender);

		const [port] = event.ports;
		if (!ref) {
			console.error(`Stomp: no controller registered for ${directory}`);
			// nothing will serve it: the page's sockets fail at once rather
			// than wait for good (Chrome 157 fires no close event for a port
			// let go of)
			try {
				port?.postMessage({ [TRANSPORT_GONE]: true });
			} catch {
				// port already detached or closed
			} finally {
				try {
					port?.close();
				} catch {
					// already closed
				}
			}
			return;
		}

		ref.rpc
			.call(
				'initRemoteTransport',
				ref.transportClients && sender ? { port, client: sender } : port,
				[port],
			)
			.catch(() => {});
	} else if (INIT_PAGE_MODULES in data) {
		// a proxied top's library realm (src/inject/rewriter.ts): its
		// controller answers on the port, this worker only passes it on (a
		// compiled module does not cross into or out of a service worker)
		const { directory } = data[INIT_PAGE_MODULES] as InitPageModulesMessage;
		const [port] = event.ports;
		if (port)
			controllers
				.get(directory)
				?.rpc.call('pageModules', port, [port])
				.catch(() => {});
	}
}

/**
 * A routed request takes as long as its origin takes, as natively: Chrome
 * puts no time limit on a request's headers (a server that holds them for
 * minutes, a long poll, is answered when it answers). What bounds it is
 * Chrome's own limit on a service worker's fetch event, which applies to
 * this worker as to any site's: a respondWith not settled in 5 minutes is
 * a network error (measured on Chrome 157: 310 s, against 330 s answered
 * with no worker in between), and a worker of a newer build activates
 * after the same while however long a request of this one hangs. The
 * worker used to answer 504 after 60 s (120 s for documents and media),
 * which cut short every slow answer Chrome waits for (office.com's scripts
 * behind a slow transport). `config.fetchTimeout` sets a bound (tests).
 */
const isDocumentDestination = (destination: RequestDestination): boolean =>
	destination === 'document' ||
	destination === 'iframe' ||
	destination === 'frame';

const escapeHTML = (text: string): string => {
	if (
		!text.includes('&') &&
		!text.includes('<') &&
		!text.includes('>') &&
		!text.includes('"')
	) {
		return text;
	}
	let out = '';
	let last = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		let rep: string | null = null;
		if (c === 38) rep = '&amp;';
		else if (c === 60) rep = '&lt;';
		else if (c === 62) rep = '&gt;';
		else if (c === 34) rep = '&quot;';
		if (rep !== null) {
			out += text.slice(last, i) + rep;
			last = i + 1;
		}
	}
	return last === 0 ? text : out + text.slice(last);
};

async function timedOut(
	request: Request,
	ms: number,
	ref: ControllerRef,
	client: string,
): Promise<Response> {
	const message = `Stomp: no answer for ${request.url} within ${ms / 1000} seconds`;
	console.warn(message);
	if (isDocumentDestination(request.destination)) {
		// the page tells the host where its frame is, once the real URL is known
		const real = ref.ready?.realURL(request.url);
		const report = real ? { client } : undefined;
		return (
			(await hostErrorPage(
				ref.config,
				{
					url: real ?? request.url,
					status: 504,
					error: message,
					kind: 'timeout',
				},
				report,
			)) ??
			new Response(
				`<!doctype html>${real ? errorReportScript(real, client) : ''}<title>504</title><h1>504</h1><p>${escapeHTML(message)}</p>`,
				{
					status: 504,
					headers: { 'content-type': 'text/html; charset=utf-8' },
				},
			)
		);
	}
	return new Response(null, { status: 504 });
}

/** the response, or a 504 when it takes longer than a bound set by config.fetchTimeout (tests) */
function bounded(
	event: FetchEvent,
	response: Promise<Response>,
	ref: ControllerRef,
): Promise<Response> {
	const { request } = event;
	const ms = ref.config.fetchTimeout;
	if (!ms) return response;
	let timer: ReturnType<typeof setTimeout>;
	let late = false;
	const timeout = new Promise<Response>((resolve) => {
		timer = setTimeout(() => {
			late = true;
			resolve(timedOut(request, ms, ref, event.resultingClientId));
		}, ms);
	});
	// the answer that comes after the 504 went out is read by nobody: its
	// body is cancelled, or the transport goes on receiving it
	response.then(
		(answer) => {
			if (late) answer.body?.cancel().catch(() => {});
		},
		() => {},
	);
	const clearTimer = () => clearTimeout(timer);
	response.then(clearTimer, clearTimer);
	return Promise.race([response, timeout]);
}

/** a navigation's destinations: a document of the proxy's in a frame or a window */
function isNavigationDestination(destination: string): boolean {
	return (
		destination === 'document' ||
		destination === 'iframe' ||
		destination === 'frame' ||
		destination === 'embed' ||
		destination === 'object'
	);
}

/**
 * In a host whose page is cross-origin isolated (config.isolated) a frame's
 * document without an embedder policy does not load at all, and a subresource
 * or worker without a resource policy is blocked by COEP when loaded across
 * site-pool origins. The responses the rewriter serves carry theirs
 * (src/isolation.ts, src/server/rewrites.ts); this covers every other one this
 * worker makes (an error page, an inline document, an emulated service
 * worker's script, or a synthetic subresource), leaving responses that already
 * have their policy untouched so Cache API entries keep V8 compiled bytecode.
 */
async function isolatedHost(
	request: Request,
	answer: Promise<Response>,
): Promise<Response> {
	const response = await answer;
	const navigation =
		request.mode === 'navigate' && isNavigationDestination(request.destination);
	const worker =
		request.destination === 'worker' || request.destination === 'sharedworker';
	// a redirect on the way to a frame needs no embedder policy, only the
	// resource policy that lets a host's page of another origin have it
	// (measured: without it the frame does not load)
	const redirect = response.status >= 300 && response.status < 400;
	if (
		// the network's own answer (a file of the host's server), or a network error
		response.url !== '' ||
		response.type !== 'default'
	)
		return response;
	let hasCoep = false;
	let hasCorp = false;
	if (redirect) {
		if (!navigation || response.headers.has('cross-origin-resource-policy'))
			return response;
	} else if (navigation) {
		if (response.headers.has('cross-origin-embedder-policy')) return response;
	} else if (worker) {
		hasCoep = response.headers.has('cross-origin-embedder-policy');
		hasCorp = response.headers.has('cross-origin-resource-policy');
		if (hasCoep && hasCorp) return response;
	} else if (response.headers.has('cross-origin-resource-policy')) {
		return response;
	}
	const headers = new Headers(response.headers);
	if (redirect) headers.set('cross-origin-resource-policy', 'cross-origin');
	else if (navigation)
		isolationResponseHeaders(headers, {
			isolated: false,
			topLevel: request.destination === 'document',
		});
	else if (worker) {
		if (!hasCoep)
			headers.set('cross-origin-embedder-policy', SERVED_EMBEDDER_POLICY);
		if (!hasCorp) headers.set('cross-origin-resource-policy', 'cross-origin');
	} else headers.set('cross-origin-resource-policy', 'cross-origin');
	return new Response(redirect ? null : response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * A link route's answer (src/visited.ts) is no controller's own: made for a
 * host's page that is cross-origin isolated when a controller of its scope
 * says its host is. With the site pool its redirect is a frame's whose
 * embedder is of another slot's origin, which Chrome refuses without the
 * resource policy (measured: blockedReason
 * corp-not-same-origin-after-defaulted-to-same-origin-by-coep).
 */
async function isolatedScope(
	request: Request,
	answer: Promise<Response>,
	scope: string,
): Promise<Response> {
	const response = await answer;
	for (const ref of controllers.values())
		if (ref.config.isolated && ref.config.scope === scope)
			return isolatedHost(request, Promise.resolve(response));
	return response;
}

/**
 * The request through its controller. A document for a controller whose tab
 * is not active right now (in the back/forward cache, or gone without its
 * port closing yet) is answered as an orphan, so a link copied from it lands
 * on a live controller; the ref stays, since the tab may come back.
 */
async function serve(event: FetchEvent, ref: ControllerRef): Promise<Response> {
	const { request } = event;
	// a navigation has no client yet; the document it creates is the one the
	// host will hear from, so the report carries that id
	const clientId =
		request.mode === 'navigate'
			? event.resultingClientId || event.clientId
			: event.clientId;
	if (isDocumentDestination(request.destination) && !(await alive(ref))) {
		// a slot of the site pool whose agent is gone (its renderer crashed,
		// the hub's page removed it): the hub's own origin shows the
		// document, as without a pool
		const hub = ref.slot ? slotHome(ref.config) : undefined;
		if (hub && request.mode === 'navigate') return toHub(request, hub);
		const orphan = orphanOf(pathnameOf(request.url), ref);
		if (orphan) return answerOrphan(request, orphan);
		// nothing else live under the scope: the controller's own error page
		return orphanError(request, ref.config, ref.directory, ref.config.codec);
	}
	noteRequestClients(
		request.destination,
		event.clientId,
		event.resultingClientId,
	);
	const server = ref.ready ?? (await ref.server);
	if (ref.slots && request.mode === 'navigate') {
		const away = await leaveSlot(request, ref, server);
		if (away) return away;
	}
	// the document this navigation makes is this worker's: its inject's load
	// channel is the first its client opens (loadGrants.ts)
	if (request.mode === 'navigate') servedLoadClient(event.resultingClientId);
	const matched = server.router.match(request.url);
	const answer = matched
		? server.router.route(
				request,
				{
					clientId,
					requestClientId: event.clientId,
					resultingClientId: event.resultingClientId,
					isReload: (event as FetchEvent & { isReload?: boolean }).isReload,
					waitUntil: (promise) => event.waitUntil(promise),
				},
				matched,
			)
		: sealedFromHost(ref.config.codec)
			? keptFromHost(request)
			: fetch(request);
	if (!ref.slots || request.mode !== 'navigate') return answer;
	// (a link route's redirect goes on to its slot: onItsSlot)
	const response = await linkOnItsSlot(ref, await answer);
	return ref.slot ? originKeyed(response) : response;
}

/** a redirect of a navigation to a link route, sent to its slot's (onItsSlot) */
async function linkOnItsSlot(
	ref: ControllerRef,
	response: Response,
): Promise<Response> {
	const status = response.status;
	const location =
		status === 301 ||
		status === 302 ||
		status === 303 ||
		status === 307 ||
		status === 308
			? response.headers.get('location')
			: null;
	if (
		!location ||
		!isLinkRoute(location, `${self.location.origin}${ref.config.scope}`)
	)
		return response;
	const moved = await onItsSlot(ref, location);
	if (moved === location) return response;
	const headers = new Headers(response.headers);
	headers.set('location', moved);
	return new Response(null, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * The site pool: navigations on their way here from another slot's worker
 * (`arrive`), by routed path; each is taken by the navigation it names
 */
const arrivals = new Map<string, { arrival: SiteArrival; at: number }>();
/** how long an arrival waits for its navigation */
const ARRIVAL_TTL_MS = 10000;
const ARRIVALS_KEPT = 512;
const ARRIVALS_EVICT_BATCH = Math.max(1, ARRIVALS_KEPT >> 3);

function expectArrival(arrival: SiteArrival) {
	if (typeof arrival?.path !== 'string') return;
	const now = Date.now();
	for (const [path, entry] of arrivals) {
		if (now - entry.at > ARRIVAL_TTL_MS) arrivals.delete(path);
		else break;
	}
	arrivals.delete(arrival.path);
	if (arrivals.size >= ARRIVALS_KEPT) {
		let removed = 0;
		for (const oldest of arrivals.keys()) {
			arrivals.delete(oldest);
			if (++removed >= ARRIVALS_EVICT_BATCH) break;
		}
	}
	arrivals.set(arrival.path, { arrival, at: now });
}

/** the same route on the hub's origin (a slot of the site pool that cannot show it) */
function toHub(request: Request, hub: string): Response {
	const url = new URL(request.url);
	const scope = scopePathname();
	// marked (HOMED_SEGMENT), so the hub's worker keeps it rather than send
	// it back to this slot before the hub heard the agent is gone
	const path = url.pathname.startsWith(scope)
		? `${scope}${HOMED_SEGMENT}${url.pathname.slice(scope.length)}`
		: url.pathname;
	return new Response(null, {
		status: 307,
		headers: {
			location: `${hub}${path}${url.search}`,
			'cache-control': 'no-store',
			// a frame's embedder of another slot's origin under an isolated
			// host refuses it without (isolatedHost); this worker may know
			// no controller to ask whether the host is
			'cross-origin-resource-policy': 'cross-origin',
		},
	});
}

/**
 * The site pool: the segment after the scope of a navigation a slot's
 * worker sends to the hub's origin because its agent is gone. The hub's
 * worker answers it with a 307 to the route without it, which it then
 * serves itself (HOMED_MS), and tells the hub the slot is gone. It is no
 * address (an id has no `~`).
 */
const HOMED_SEGMENT = '~home/';
/** routed path and query -> when the slot sent it back */
const homed = new Map<string, number>();
/** how long a navigation sent back from a slot is kept on the hub's origin */
const HOMED_MS = 10000;
const HOMED_KEPT = 512;
const HOMED_EVICT_BATCH = Math.max(1, HOMED_KEPT >> 3);
const SLOTS_KEPT = 512;
const SLOTS_EVICT_BATCH = Math.max(1, SLOTS_KEPT >> 3);

function rememberSlot(ref: ControllerRef, site: string, slot: string) {
	const slots = ref.slots;
	if (!slots) return;
	slots.delete(site);
	if (slots.size >= SLOTS_KEPT) {
		let removed = 0;
		for (const oldest of slots.keys()) {
			slots.delete(oldest);
			if (++removed >= SLOTS_EVICT_BATCH) break;
		}
	}
	slots.set(site, slot);
}

/** a navigation a slot sent back (HOMED_SEGMENT): the route without the mark, remembered */
function unmarkHomed(request: Request): Response | null {
	const url = new URL(request.url);
	const scope = scopePathname();
	if (!url.pathname.startsWith(`${scope}${HOMED_SEGMENT}`)) return null;
	if (request.mode !== 'navigate') return new Response(null, { status: 404 });
	const path = `${scope}${url.pathname.slice(scope.length + HOMED_SEGMENT.length)}`;
	const now = Date.now();
	for (const [key, at] of homed) {
		if (now - at > HOMED_MS) homed.delete(key);
		else break;
	}
	const homedKey = `${path}${url.search}`;
	homed.delete(homedKey);
	if (homed.size >= HOMED_KEPT) {
		let removed = 0;
		for (const oldest of homed.keys()) {
			homed.delete(oldest);
			if (++removed >= HOMED_EVICT_BATCH) break;
		}
	}
	homed.set(homedKey, now);
	return new Response(null, {
		status: 307,
		headers: {
			location: `${url.origin}${path}${url.search}`,
			'cache-control': 'no-store',
			// (toHub)
			'cross-origin-resource-policy': 'cross-origin',
		},
	});
}

/** `url` without the mark of a navigation a slot sent back (HOMED_SEGMENT) */
function unhomed(url: string): string {
	if (!url.includes(HOMED_SEGMENT)) return url;
	const parsed = new URL(url);
	const scope = scopePathname();
	if (!parsed.pathname.startsWith(`${scope}${HOMED_SEGMENT}`)) return url;
	parsed.pathname = `${scope}${parsed.pathname.slice(scope.length + HOMED_SEGMENT.length)}`;
	return parsed.href;
}

/**
 * A request under an address no controller of this run of the worker has:
 * the network's, unless it is a navigation at the address of a slot's
 * agent that is gone (its renderer crashed and took this worker with it),
 * which goes to the hub's origin, as without a pool
 */
async function unclaimed(
	request: Request,
	pathname: string,
): Promise<Response> {
	if (request.mode === 'navigate' && addressShaped(pathname)) {
		const scope = scopePathname();
		const [id] = splitSegment(pathname, scope.length)!;
		const hub = await addressHub(`${scope}${id}/`).catch(() => undefined);
		if (hub && hub !== location.origin) return toHub(request, hub);
	}
	if (await sealedHere()) return keptFromHost(request);
	return fetch(request);
}

/** the arrival `request` (a navigation to `url`) was told of, taken */
function takeArrival(
	request: Request,
	url: string,
	directory: string,
	nested: string | null,
) {
	if (arrivals.size === 0) return;
	const routed = new URL(request.url);
	const path = `${routed.pathname}${routed.search}`;
	const arrived = arrivals.get(path);
	if (!arrived) return;
	arrivals.delete(path);
	siteArrived(request, url, arrived.arrival);
	contextArrived(
		arrived.arrival.context,
		arrived.arrival.referrer
			? `${routed.origin}${arrived.arrival.referrer}`
			: null,
		directory,
		nested === null,
	);
	visitedArrived(request.url, arrived.arrival.visited);
}

/**
 * The site pool (src/controller/sitePool.ts): a navigation to a document of
 * a site that is shown from another slot goes there, a 307 to the same route
 * on that slot's origin once the controller has that slot's worker up and
 * has handed it what this worker knew of the navigation. A navigation that
 * came from another slot's worker takes what that worker sent. Null: it is
 * this slot's to answer (the site's slot is this one, or the pool could not
 * say).
 */
async function leaveSlot(
	request: Request,
	ref: ControllerRef,
	server: StompServer,
): Promise<Response | null> {
	const reqUrl = request.url;
	const path = pathnameAndSearch(reqUrl);
	const qIdx = path.indexOf('?');
	const reqPathname = qIdx === -1 ? path : path.slice(0, qIdx);
	const locOrigin = location.origin;
	const reqOrigin =
		reqUrl.startsWith(locOrigin) &&
		(reqUrl.length === locOrigin.length ||
			reqUrl.charCodeAt(locOrigin.length) === 47)
			? locOrigin
			: new URL(reqUrl).origin;
	const routed = server.routeOf(reqUrl);
	if (!routed) return null;
	let target: string;
	try {
		target = schemefulSite(routed.url, publicSuffix);
	} catch (error) {
		return null;
	}
	// the document the navigation makes is a frame's when its route is a
	// nested one (its main frame's origin)
	const nested = nestedTopOf(reqPathname, ref.directory, server.codec);
	const here = () => {
		takeArrival(request, routed.url, ref.directory, nested);
		return null;
	};
	// the hub's worker: a navigation the site's slot sent back (its agent is
	// gone) stays here, and the hub leaves that slot out
	if (!ref.slot && homed.has(path)) {
		homed.delete(path);
		rememberSlot(ref, target, reqOrigin);
		ref.rpc.call('siteHomed', target).catch(() => {});
		return here();
	}
	// a form's route answers with a redirect to its document's route, which
	// is what leaves: served where the document that submitted the form is
	// (its referrer, its client, the policies it is judged by), as without
	// a pool
	if (
		routed.resource === 'html:form' ||
		routed.resource.startsWith('html:form:')
	)
		return here();
	// an inline document's route (src/server/inline.ts) is on the origin of
	// the document that registered it, whose worker alone holds its token:
	// served here, as that document's, or refused here with the error page.
	// Its URL names the referrer, whose site's slot never has the token, and
	// sending it there would only turn a live document into the error page.
	if (routed.resource.startsWith('inline:')) return here();
	// an extension's page (a background, a popup, an offscreen document) is
	// the hub's: its worker alone keeps the extensions, and its runtime
	// talks to the hub on this origin's channels
	if (!ref.slot && extensionOfURL(routed.url)) return here();
	// a route of a route of the proxy (a double route): the router answers it
	// here with a redirect to the inner route, on its own origin already.
	// Any other URL of the proxy's origins is a site like another
	// (proxy-ception), shown from a slot of its own
	let routedURL: URL;
	try {
		routedURL = new URL(routed.url);
	} catch {
		return here();
	}
	if (
		proxyOrigins(ref.config).includes(routedURL.origin) &&
		unwrapRoute(routedURL, server.codec, ref.directory)
	)
		return here();
	let slot = ref.slots!.get(target);
	if (slot === undefined) {
		try {
			slot = (await ref.rpc.call('siteSlot', target)) ?? undefined;
		} catch (error) {
			// a controller of a build without the pool, or one gone
		}
		if (slot === undefined) return here();
		rememberSlot(ref, target, slot);
	}
	if (slot === reqOrigin) return here();
	// (the visit a link route began goes on there: visitedHops.ts)
	const visited = takeVisitedHop(request.url);
	const departure = await siteDeparture(
		request,
		routed.url,
		ref.config.navigationHintWait ?? NAVIGATION_HINT_WAIT_MS,
		(first) => server.routeOf(first)?.url ?? null,
		nestedTopOf(reqPathname, ref.directory, server.codec) !== null,
	);
	// a later hop the policies of its chain refuse: refused here, where the
	// documents that told them are (they hear of a report-only one)
	if (departure.refused) return Response.redirect(departure.refused, 302);
	// served here after all, as it would have been
	const servedHere = () => {
		if (visited) rememberVisitedHop(request.url, visited);
		if (departure.referrer !== undefined || departure.hop || departure.hint)
			siteArrived(request, routed.url, { path, ...departure });
		return null;
	};
	const departingReferrer = departure.referrer
		? `${reqOrigin}${departure.referrer}`
		: null;
	const mixed = departingMixedContent(request, departingReferrer, nested, {
		directory: ref.directory,
		codec: server.codec,
		shields: server.shields,
	});
	if (mixed) return mixed;
	// a window the browser holds COOP same-origin for (src/coop.ts realPolicy):
	// that policy keeps the window's browsing context group only for a
	// document of the same real origin, so a document that keeps the group
	// natively (one that sends none) would leave it on another slot's
	// origin, whatever header it got there. Such a navigation is served
	// here, where the real policy keeps the group or switches it as natively
	const coop = departure.chain?.coop as OpenerFacts | undefined;
	if (
		nested === null &&
		request.destination === 'document' &&
		coop?.[3] === 'same-origin' &&
		!switchesGroup(coop, '', routedURL.origin)
	)
		return servedHere();
	const context = await contextDeparture(
		departingReferrer,
		nested,
		ref.directory,
	);
	let origin: string | null = null;
	try {
		const arrival: Parameters<typeof ref.rpc.call<'crossSite'>>[1]['arrival'] =
			{
				path,
				...departure,
			};
		if (context) arrival.context = context;
		if (visited) arrival.visited = { hop: visited };
		origin = await ref.rpc.call('crossSite', {
			site: target,
			arrival,
		});
	} catch (error) {
		// the controller is gone
	}
	if (!origin || origin === reqOrigin) return servedHere();
	return new Response(null, {
		status: 307,
		headers: { location: `${origin}${path}`, 'cache-control': 'no-store' },
	});
}

/** how long a navigation with no referrer waits for its document's hint before it leaves for another site */
const NAVIGATION_HINT_WAIT_MS = 100;

/**
 * A document of a slot of the site pool asks for an agent cluster keyed by
 * its origin: the slots are of one site to the browser (one host, other
 * ports), and only so does each get a process of its own
 * (docs/process-model.md)
 */
function originKeyed(response: Response): Response {
	if (response.type === 'opaqueredirect' || response.status === 0)
		return response;
	try {
		response.headers.set('origin-agent-cluster', '?1');
		return response;
	} catch (error) {
		// a response whose headers are the network's
	}
	const headers = new Headers(response.headers);
	headers.set('origin-agent-cluster', '?1');
	const nullBody =
		response.status === 204 ||
		response.status === 205 ||
		response.status === 304;
	return new Response(nullBody ? null : response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * Whether this worker's routes are kept from the host's server
 * (sealedFromHost: Tor mode's siv codec, docs/tor.md). Such a worker never
 * hands a request at one of its routes to the network, where only the
 * host's server would answer it: it reads nothing of the site there, but
 * the request would still carry what the page sent (a POST's body, its
 * fetch's URL as the rewriter missed it) and say that and when the page
 * asked. A request that no controller answers (its tab is gone, the worker
 * started again and no controller came back in the revive window, a route
 * the router does not take) fails instead, a document with a page that
 * says so. Set by the first controller of such a codec, and from the
 * database when the worker starts (servedSealedCodec).
 */
let sealedScope = false;
const sealedKnown = servedSealedCodec().then(
	(served) => {
		if (served) sealedScope = true;
	},
	() => {},
);
/** whether this worker's routes are kept from the host, once its database said */
async function sealedHere(): Promise<boolean> {
	await sealedKnown;
	return sealedScope;
}

/**
 * The answer to a request at a route no controller takes, in a worker whose
 * routes the host must not read (sealedScope): a network error, as Tor
 * mode's failures are, and for a document a page that says why
 */
function keptFromHost(request: Request): Response {
	if (!isDocumentDestination(request.destination)) return Response.error();
	return new Response(
		'<!doctype html><meta charset="utf-8"><title>Not available</title><p>This page belonged to a tab that is gone. Open it again from a tab.</p>',
		{
			status: 404,
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'cache-control': 'no-store',
			},
		},
	);
}

/** when this worker (re)started: its first moments are the revive window */
const STARTED_AT = Date.now();
/**
 * When the revive window began: the start, and again the activation. A new
 * build's worker starts when it installs and may wait long before it
 * activates (Chrome activates it once the old one has no event in
 * progress); from then on every controller's address is its, and none has
 * shaken hands with it yet. The window from its start was long over, and
 * what the pages asked before their controller's handshake reached it went
 * to the host's server (a frame's whoami, its scripts, its storage calls).
 */
let reviveFrom = STARTED_AT;
/** this run of the worker, to its controllers (ReviveMessage) */
const INSTANCE = `${STARTED_AT.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
/**
 * How long after the worker starts a routed request whose controller has not
 * registered yet waits for it. A restarted worker knows no controller until
 * they answer its revive (below), which takes a moment, more when the
 * controller checks first; a request in that window would otherwise fall
 * through to the host's server.
 */
const REVIVE_HOLD_MS = 3000;
/** requests waiting for a controller to register, woken by every registration */
const registrationWaiters = new Set<() => void>();
/** call page pathnames seen from controller handshakes or callPage() matches */
const seenCallPages = new Set<string>();

/** a routed address under this worker's scope: `<scope><id>/<route>` */
function addressShaped(pathname: string): boolean {
	const scope = scopePathname();
	if (!pathname.startsWith(scope)) return false;
	const match = splitSegment(pathname, scope.length);
	return !!match && isControllerId(match[0]);
}

/** the answer for a request whose controller is known, or null when no controller of ours takes it */
function answerFor(
	event: FetchEvent,
	pathname: string,
	knownRef?: ControllerRef,
): Promise<Response> | null {
	const ref =
		knownRef ?? controllerFor(pathname) ?? closedFor(event.request, pathname);
	if (ref) {
		// the server is still opening its databases: decide once it's up
		if (ref.ready && !ref.ready.router.willRoute(event.request.url))
			return null;
		const answer = bounded(event, serve(event, ref), ref);
		return ref.config.isolated ? isolatedHost(event.request, answer) : answer;
	}
	const orphan = orphanOf(pathname);
	if (!orphan) return null;
	// an address without a controller is answered for a host's page all the
	// same (a redirect to the controller that takes it over, the error
	// page): isolated when a controller that is left says its host is
	const answer = answerOrphan(event.request, orphan);
	for (const other of controllers.values())
		if (other.config.isolated) return isolatedHost(event.request, answer);
	return answer;
}

/**
 * A request in the revive window: held until its own controller registers
 * (another tab's registering does not count: that tab's controller would
 * take the address over as an orphan's) or the window ends, then answered
 * as it would have been, the network last
 */
async function heldForRevive(
	event: FetchEvent,
	pathname: string,
): Promise<Response> {
	await registered(() => !!controllerFor(pathname));
	return answerFor(event, pathname) ?? unclaimed(event.request, pathname);
}

async function heldCallPage(
	event: FetchEvent,
	pathname: string,
	deadline?: number,
): Promise<Response> {
	await registered(() => !!callPageResponse(pathname), deadline);
	return callPageResponse(pathname) ?? fetch(event.request);
}

/** resolves once `there()` holds (looked at with every registration), or when the revive window ends */
async function registered(
	there: () => boolean,
	deadline = reviveFrom + REVIVE_HOLD_MS,
): Promise<void> {
	while (!there() && Date.now() < deadline)
		await new Promise<void>((resolve) => {
			const wake = () => {
				registrationWaiters.delete(wake);
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
			registrationWaiters.add(wake);
		});
}

/** the scope `pathname` is a link route of (src/visited.ts), if it is one */
function linkScopeOf(pathname: string): string | null {
	if (!pathname.includes(LINK_SEGMENT)) return null;
	const own = scopePathname();
	if (isLinkRoute(pathname, own)) return own;
	for (const ref of controllers.values()) {
		const scope = ref.config.scope;
		if (scope !== own && isLinkRoute(pathname, scope)) return scope;
	}
	return null;
}

/** how long a link route waits for the hint of the document that navigates */
const LINK_HINT_WAIT_MS = 100;

/**
 * A link route (src/visited.ts): the URL a link of a proxied document has
 * for the browser, which names the link's partition and no controller. It
 * is answered with a redirect to the document's address, so the browser's
 * history records the link route under the navigation's own key, and a
 * later link of the same partition, in any tab, reads visited as natively.
 *
 * Which controller, and whether its frame is a nested one: the navigation's
 * referrer when it is a routed document (the link's own, as the link's
 * route used to say) and what the document that navigates told the worker
 * (NAVIGATION_HINT: all there is without a referrer, and the frame's kind
 * for a document a page wrote itself), else the newest live controller, at
 * the top level.
 *
 * Chrome counts a visit from a top-level site's own origin for the visited
 * URL's own site as well (self-links, makesSelfLink): such a navigation
 * goes through the link route of that site's context first.
 */
async function answerLink(event: FetchEvent, scope: string): Promise<Response> {
	const { request } = event;
	const back = linkArrival(request.url);
	if (back)
		return new Response(null, {
			status: 307,
			headers: { location: back, 'cache-control': 'no-store' },
		});
	const deadline = reviveFrom + REVIVE_HOLD_MS;
	while (!scopeControllers(scope).length && Date.now() < deadline)
		await new Promise<void>((resolve) => {
			const wake = () => {
				registrationWaiters.delete(wake);
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(wake, Math.max(0, deadline - Date.now()));
			registrationWaiters.add(wake);
		});
	const live = scopeControllers(scope);
	if (!live.length)
		return (await sealedHere()) ? keptFromHost(request) : fetch(request);
	const state = takeVisitedHop(request.url);
	const stated = state?.directory
		? controllers.get(state.directory)
		: undefined;
	// the document that started the navigation, when the browser names it
	let referrer: { ref: ControllerRef; kind: string } | undefined;
	if (request.referrer) {
		try {
			const from = new URL(request.referrer);
			const ref =
				from.origin === location.origin ? controllerFor(from.pathname) : null;
			if (ref?.ready && ref.config.scope === scope) {
				const kindEnd = from.pathname.indexOf('/', ref.directory.length);
				referrer = {
					ref,
					kind:
						kindEnd === -1
							? from.pathname.slice(ref.directory.length)
							: from.pathname.slice(ref.directory.length, kindEnd),
				};
			}
		} catch (error) {
			// no referrer
		}
	}
	let parsed: ReturnType<StompServer['linkOf']> =
		stated?.ready?.linkOf(request.url) ??
		referrer?.ref?.ready?.linkOf(request.url) ??
		null;
	if (!parsed) {
		for (let i = 0; i < live.length; i++) {
			parsed = live[i].ready?.linkOf(request.url) ?? null;
			if (parsed) break;
		}
	}
	if (!parsed)
		return new Response(
			'<!doctype html><title>404</title><p>Stomp: not a link of a live controller</p>',
			{ status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } },
		);
	// (a document tells of every navigation it starts, so the hint is
	// there, or on its way: only a navigation no document started, a host's
	// or the user's own, waits the whole time)
	const hint = state
		? peekNavigationHint(parsed.url.href)
		: await awaitNavigationHintPeek(
				parsed.url.href,
				live[0].config.navigationHintWait ?? LINK_HINT_WAIT_MS,
			);
	const hinted = hint ? controllers.get(hint.directory) : undefined;
	let ref =
		stated ??
		referrer?.ref ??
		(hinted?.config.scope === scope ? hinted : undefined);
	if (!ref?.ready?.linkOf(request.url) || !(await alive(ref)))
		ref = await newestAlive(
			live.filter((candidate) => candidate.ready!.linkOf(request.url)),
		);
	if (!ref)
		return orphanError(request, live[0].config, scope, live[0].config.codec);
	// the frame's kind of route: the referrer's own when the document that
	// navigates is the one at that address, else what the document said (one
	// a page wrote itself, whose referrer is its creator's address)
	const nested =
		state?.nested ??
		(hinted === ref && !hint!.own
			? hint!.nested
			: referrer?.ref === ref && referrer.kind.startsWith('html')
				? (nestedMarkOfKind(referrer.kind, ref.ready!.codec) ?? false)
				: hinted === ref
					? hint!.nested
					: false);
	const hop: VisitedHop & { nested: string | false } = {
		context: state?.context ?? parsed.context,
		nested,
		hops: (state?.hops ?? 0) + 1,
	};
	if (state?.crossed) hop.crossed = true;
	const next = await linkStep(ref, parsed, hop);
	return new Response(null, {
		status: 307,
		headers: { location: ref.slots ? await onItsSlot(ref, next) : next },
	});
}

/**
 * Where a link route's navigation goes next, remembered for that URL: the
 * link route of the visited URL's own site's context (Chrome's self-links,
 * makesSelfLink), else the document's address. With the site pool, the
 * self-link only when that site is shown from this slot: Chrome keys the
 * visit by the frame origin of the document that started the navigation,
 * which is this slot, and the visited URL's own site's documents, shown
 * from another, would never read it (docs/site-pool.md).
 */
async function linkStep(
	ref: ControllerRef,
	link: { context: VisitedContext; url: URL },
	hop: VisitedHop & { nested: string | false },
): Promise<string> {
	const ready = ref.ready!;
	const self = selfContext(link.url, publicSuffix);
	if (
		makesSelfLink(hop.context) &&
		!sameContext(link.context, self) &&
		(!ref.slots || (await slotOf(ref, self.top)) === location.origin)
	) {
		const next = ready.linkRoute(self, link.url);
		rememberVisitedHop(next, { ...hop, directory: ref.directory });
		return next;
	}
	const target = ready.routeAs(
		`html${hop.nested ? `:nested:${ready.codec.encode(hop.nested)}` : ''}`,
		link.url.href,
	);
	const remembered: VisitedHop = {
		context: hop.context,
		hops: hop.hops,
	};
	if (hop.crossed) remembered.crossed = true;
	rememberVisitedHop(target, remembered);
	return target;
}

/** the site pool: the origin of the slot `site` is shown from, null when the pool cannot say */
async function slotOf(
	ref: ControllerRef,
	site: string,
): Promise<string | null> {
	const known = ref.slots!.get(site);
	if (known !== undefined) return known;
	try {
		const slot = await ref.rpc.call('siteSlot', site);
		if (slot) rememberSlot(ref, site, slot);
		return slot ?? null;
	} catch (error) {
		// a controller of a build without the pool, or one gone
		return null;
	}
}

/** zero-alloc pathname extraction for canonical URLs, falling back to URL */
function pathnameOf(url: string): string {
	const span = canonicalHttpSpan(url);
	if (span !== 0) {
		const slash = span & 0xfffff;
		const len = url.length;
		if (slash >= len || url.charCodeAt(slash) !== 47) return '/';
		let end = slash;
		let safe = true;
		let prevSlash = false;
		for (; end < len; end++) {
			const c = url.charCodeAt(end);
			if (c === 63 || c === 35) break;
			if (
				c <= 32 ||
				c >= 127 ||
				c === 92 ||
				c === 37 ||
				c === 34 ||
				c === 60 ||
				c === 62 ||
				c === 96 ||
				c === 123 ||
				c === 125
			) {
				safe = false;
				break;
			}
			if (c === 46 && prevSlash) {
				safe = false;
				break;
			}
			prevSlash = c === 47;
		}
		if (safe) return url.slice(slash, end);
	}
	return new URL(url).pathname;
}

/** zero-alloc pathname+search extraction for canonical URLs, falling back to URL */
function pathnameAndSearch(url: string): string {
	const len = url.length;
	let hostStart = 0;
	if (len > 8 && url.startsWith('https://')) hostStart = 8;
	else if (len > 7 && url.startsWith('http://')) hostStart = 7;
	if (hostStart !== 0) {
		let slash = -1;
		let hostOk = true;
		let lastDot = hostStart - 1;
		for (let i = hostStart; i < len; i++) {
			const c = url.charCodeAt(i);
			if (c === 47) {
				slash = i;
				break;
			}
			if (c === 46) {
				if (i === lastDot + 1) {
					hostOk = false;
					break;
				}
				lastDot = i;
				continue;
			}
			if (
				c === 45 &&
				i === lastDot + 4 &&
				url.charCodeAt(i - 3) === 120 &&
				url.charCodeAt(i - 2) === 110 &&
				url.charCodeAt(i - 1) === 45
			) {
				hostOk = false;
				break;
			}
			if (
				c === 63 || // ?
				c === 35 || // #
				c === 92 || // \
				c === 64 || // @
				c <= 32 ||
				c >= 127
			) {
				hostOk = false;
				break;
			}
		}
		if (hostOk && slash > hostStart) {
			const hash = url.indexOf('#', slash);
			const end = hash === -1 ? len : hash;
			let safe = true;
			let prevSlash = true;
			for (let i = slash + 1; i < end; i++) {
				const c = url.charCodeAt(i);
				if (
					c <= 32 ||
					c >= 127 ||
					c === 34 || // "
					c === 37 || // %
					c === 39 || // '
					c === 60 || // <
					c === 62 || // >
					c === 92 || // \
					c === 94 || // ^
					c === 96 || // `
					c === 123 || // {
					c === 124 || // |
					c === 125 // }
				) {
					safe = false;
					break;
				}
				if (c === 46 && prevSlash) {
					safe = false;
					break;
				}
				prevSlash = c === 47;
			}
			if (safe) return hash === -1 ? url.slice(slash) : url.slice(slash, hash);
		}
	}
	const { pathname, search } = new URL(url);
	return `${pathname}${search}`;
}

export function isHttpOrHttpsUrl(raw: string): boolean {
	const len = raw.length;
	let start = 0;
	if (raw.startsWith('https://')) start = 8;
	else if (raw.startsWith('http://')) start = 7;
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
			} else if ((c < 97 || c > 122) && (c < 48 || c > 57)) {
				valid = false;
				break;
			}
			prev = c;
			i++;
		}
		if (valid && end > start && end > labelStart && prev !== 45) {
			const lastFirst = raw.charCodeAt(labelStart);
			if (lastFirst >= 97 && lastFirst <= 122) {
				const xn = raw.indexOf('xn--', start);
				if (xn === -1 || xn >= end) return true;
			}
		}
	}
	if (!raw || raw.indexOf(':') === -1) return false;
	try {
		const proto = new URL(raw).protocol;
		return proto === 'http:' || proto === 'https:';
	} catch {
		return false;
	}
}

/** the URL a link route of another slot's sends the browser on to (SiteArrival `visited.back`), taken */
function linkArrival(url: string): string | null {
	if (arrivals.size === 0) return null;
	const key = pathnameAndSearch(url);
	const arrived = arrivals.get(key);
	const back = arrived?.arrival.visited?.back;
	if (typeof back !== 'string') return null;
	arrivals.delete(key);
	if (Date.now() - arrived!.at > ARRIVAL_TTL_MS) return null;
	return isHttpOrHttpsUrl(back) ? back : null;
}

/**
 * The site pool: a link route (src/visited.ts) a navigation goes through
 * belongs on the origin of the documents whose links name it, the slot of
 * its context's site, where Chrome's history keys the visit by that frame
 * origin. One of another slot's goes there: that slot's worker is told where
 * the navigation goes on to (the next step, as this worker's own link route
 * would have answered it) and sends the browser straight back, so the
 * navigation stays this worker's. `location` as it is otherwise.
 */
async function onItsSlot(
	ref: ControllerRef,
	location: string,
): Promise<string> {
	const ready = ref.ready ?? (await ref.server);
	const link = ready.linkOf(location);
	if (!link || link.context.frame === 'null') return location;
	const url = new URL(location);
	let site: string;
	try {
		site = schemefulSite(link.context.frame, publicSuffix);
	} catch (error) {
		return location;
	}
	const slot = await slotOf(ref, site);
	if (slot === null || slot === url.origin) return location;
	const hop = takeVisitedHop(location);
	if (!hop) return location;
	const nextHop: VisitedHop & { nested: string | false } = {
		context: hop.context,
		nested: hop.nested ?? false,
		hops: hop.hops + 1,
	};
	if (hop.crossed) nextHop.crossed = true;
	const back = await onItsSlot(ref, await linkStep(ref, link, nextHop));
	const path = `${url.pathname}${url.search}`;
	let origin: string | null = null;
	try {
		origin = await ref.rpc.call('crossSite', {
			site,
			arrival: { path, visited: { back } },
		});
	} catch (error) {
		// the controller is gone
	}
	if (!origin || origin === url.origin) {
		rememberVisitedHop(location, hop);
		return location;
	}
	return `${origin}${path}${url.hash}`;
}

// ---- the document bundles (src/version.ts DOCUMENT)

/** the store of the document bundles this worker and the ones before it kept, by URL */
const BUNDLES = 'stomp-document-bundles';
/** the bundles' files, by the names this worker's build gave them */
const OWN_BUNDLES: [BundleAsset, string][] = [
	['injectDocument', DOCUMENT],
	['injectDocumentFull', DOCUMENT_FULL],
	['rewriterLib', LIBRARY],
];

const FILE_HASH_HEX: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	FILE_HASH_HEX[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

/** the first 16 hex digits of the SHA-256 of `bytes`, as build.js names a file */
async function fileHash(bytes: ArrayBuffer): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	let hex = '';
	for (let i = 0; i < 8; i++) hex += FILE_HASH_HEX[digest[i]!];
	return hex;
}

let bundlesCache: Promise<Cache> | undefined;
function openBundlesCache(): Promise<Cache> {
	if (!bundlesCache) {
		bundlesCache = caches.open(storeName(BUNDLES)).catch((error) => {
			bundlesCache = undefined;
			throw error;
		});
	}
	return bundlesCache;
}

/**
 * Ensure a bundle response carries `Cross-Origin-Resource-Policy` so a
 * document under `Cross-Origin-Embedder-Policy` can load it even when the
 * host omits the header. When the header is already present (or the response
 * is opaque or an error), return `response` untouched so Chrome keeps its
 * compiled code cache.
 */
function ensureBundleCorp(response: Response): Response {
	if (
		response.headers.has('cross-origin-resource-policy') ||
		response.type === 'opaque' ||
		response.type === 'error'
	)
		return response;
	const headers = new Headers(response.headers);
	headers.set('cross-origin-resource-policy', 'cross-origin');
	const nullBody =
		response.status === 204 ||
		response.status === 205 ||
		response.status === 304;
	return new Response(nullBody ? null : response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

/**
 * The URLs the store holds, as this worker last read or wrote it: a
 * request is answered from the store only when its file is known to be
 * there, avoiding a cache lookup on a cold miss
 */
const keptBundles = new Set<string>();
let keptBundlesRead: Promise<void> | undefined;
function readKeptBundles() {
	keptBundlesRead ??= (async () => {
		if (typeof caches === 'undefined') return;
		for (const request of await (await openBundlesCache()).keys())
			keptBundles.add(request.url);
	})().catch(() => {
		// no store: every request goes to the browser's fetch
	});
	return keptBundlesRead;
}
readKeptBundles();
openDatabasesEarly();

/** the keeps in flight, by URL */
const keeping = new Map<string, Promise<void>>();

/**
 * Fetch (or reuse a pre-fetched) file of this build at `url` and keep it when
 * its bytes are the ones `hash` names (a host that serves another build's
 * bytes under it, as a deploy in progress may, is not kept from)
 */
function keepBundle(
	url: string,
	hash: string,
	prefetched?: Response,
): Promise<void> {
	let keep = keeping.get(url);
	if (!keep) {
		keep = (async () => {
			await readKeptBundles();
			if (keptBundles.has(url)) {
				prefetched?.body?.cancel().catch(() => {});
				return;
			}
			const response = prefetched ?? (await fetch(url));
			if (!response.ok || response.type !== 'basic') {
				response.body?.cancel().catch(() => {});
				return;
			}
			const copy = response.clone();
			if ((await fileHash(await response.arrayBuffer())) !== hash) {
				copy.body?.cancel().catch(() => {});
				return;
			}
			// a Response the browser fetched, which has its URL: Chrome keeps
			// a code cache only for such an entry
			if (typeof caches === 'undefined') {
				copy.body?.cancel().catch(() => {});
				return;
			}
			await (await openBundlesCache()).put(url, copy);
			keptBundles.add(url);
		})()
			.catch(() => {
				// not kept: the next document's load fetches it again
			})
			.finally(() => keeping.delete(url));
		keeping.set(url, keep);
	} else {
		prefetched?.body?.cancel().catch(() => {});
	}
	return keep;
}

/**
 * A document bundle's request: a proxied document's shell asks for
 * `injectDocument.js?<hash>`, one file of one build, which the host serves
 * with no-cache or for good, and the document waited for its revalidation
 * before its first script (a round trip to the host, 54 to 129 ms over a
 * link of 40 ms). A file the store holds is answered from it: this
 * worker's own build's, which it fetched once and checked against its
 * hash, or another build's that the worker before it kept (a document of
 * that worker, still open through an update, whose frames ask for it), so
 * neither is ever answered with the other's. One the store does not hold
 * goes to the browser's own fetch, as it did before (a worker's answer
 * costs the worker's thread, busy with the document then), and this
 * build's is kept for the next. The browser's memory cache answers the
 * documents after the first of a page's process itself, the file being
 * fresh under its hash. False for any other request.
 */
let cachedBundleKey = '';
let cachedBundleMap: Map<string, string> | null = null;
function bundleMap(): Map<string, string> {
	const scopePath = scopePathname();
	let key = scopePath;
	for (const ref of controllers.values()) {
		key += `\0${ref.config.scope}`;
		const assets = ref.config.assets;
		if (assets) {
			for (const [k] of OWN_BUNDLES) {
				const custom = assets[k];
				if (custom) key += `\x01${k}=${custom}`;
			}
		}
	}
	if (cachedBundleMap && key === cachedBundleKey) return cachedBundleMap;
	const scopes = new Set([scopePath]);
	const names = new Map<string, string>();
	for (const [k, hash] of OWN_BUNDLES) names.set(assetName(undefined, k), hash);
	for (const ref of controllers.values()) {
		scopes.add(ref.config.scope);
		for (const [k, hash] of OWN_BUNDLES)
			names.set(assetName(ref.config.assets, k), hash);
	}
	const map = new Map<string, string>();
	for (const scope of scopes)
		for (const [name, hash] of names) map.set(`${scope}${name}`, hash);
	cachedBundleKey = key;
	cachedBundleMap = map;
	return map;
}
function documentBundle(
	event: FetchEvent,
	origin: string,
	pathname: string,
	search: string,
): boolean {
	const { request } = event;
	if (request.method !== 'GET' || !search) return false;
	const own = bundleMap().get(pathname);
	if (own === undefined) return false;
	// its document's head is rewritten once this is answered (streamMarkup)
	if (event.clientId) bundleRequested(event.clientId);
	const crossOrigin = origin !== self.location.origin;
	const targetUrl = crossOrigin
		? `${self.location.origin}${pathname}${search}`
		: request.url;
	event.respondWith(
		(async () => {
			if (keptBundles.has(targetUrl)) {
				try {
					const kept = await (await openBundlesCache()).match(targetUrl);
					if (kept) return ensureBundleCorp(kept);
				} catch {
					// the store went (storage cleared): the network's answer
				}
				keptBundles.delete(targetUrl);
			}
			const response = await fetch(crossOrigin ? targetUrl : request);
			if (
				own &&
				search === `?${encodeURIComponent(own)}` &&
				response.ok &&
				response.type === 'basic' &&
				!keeping.has(targetUrl)
			)
				event.waitUntil(keepBundle(targetUrl, own, response.clone()));
			return ensureBundleCorp(response);
		})(),
	);
	return true;
}

/**
 * Keep this worker's bundles and the ones the worker before it kept (its
 * documents may still be open, and frames they make ask for that build's
 * file): every other build's goes
 */
async function sweepBundles() {
	if (typeof caches === 'undefined') return;
	try {
		const store = await openBundlesCache();
		const own = new Set(
			OWN_BUNDLES.map(([, hash]) =>
				hash ? `?${encodeURIComponent(hash)}` : '',
			),
		);
		const others = new Map<string, { request: Request; at: number }[]>();
		for (const request of await store.keys()) {
			const { pathname, search } = splitDispatchUrl(request.url);
			if (own.has(search)) continue;
			const rawDate = (await store.match(request))?.headers.get('date') ?? '';
			const at = rawDate ? parseHttpDateCached(rawDate) : Number.NaN;
			const list = others.get(pathname) ?? [];
			list.push({ request, at: Number.isNaN(at) ? 0 : at });
			others.set(pathname, list);
		}
		for (const list of others.values()) {
			if (list.length <= 1) continue;
			let bestIdx = 0;
			let bestAt = list[0].at;
			for (let i = 1; i < list.length; i++) {
				if (list[i].at > bestAt) {
					bestAt = list[i].at;
					bestIdx = i;
				}
			}
			for (let i = 0; i < list.length; i++) {
				if (i === bestIdx) continue;
				const { request } = list[i];
				keptBundles.delete(request.url);
				await store.delete(request);
			}
		}
	} catch {
		// Unavailable CacheStorage during sweep is non-fatal.
	}
}

/**
 * A document's question whether its synchronous request reaches this worker
 * (src/inject/dom/syncAnswer.ts): a HEAD for the rewriter library's file
 * with SYNC_PROBE_HEADER, answered here with SYNC_ANSWER_HEADER. Past the
 * worker (Chrome, WebKit) the host's server answers it as the file it
 * serves. False for any other request.
 */
function syncProbe(event: FetchEvent, pathname: string): boolean {
	const { request } = event;
	if (
		request.method !== 'HEAD' ||
		request.headers.get(SYNC_PROBE_HEADER) !== '1'
	)
		return false;
	const ownPath = `${scopePathname()}${assetName(undefined, 'rewriterLib')}`;
	let match = pathname === ownPath;
	if (!match) {
		for (const ref of controllers.values()) {
			if (
				pathname ===
				`${ref.config.scope}${assetName(ref.config.assets, 'rewriterLib')}`
			) {
				match = true;
				break;
			}
		}
	}
	if (!match) return false;
	event.respondWith(
		new Response(null, {
			status: 204,
			headers: { [SYNC_ANSWER_HEADER]: '1', 'cache-control': 'no-store' },
		}),
	);
	return true;
}

/**
 * An about:srcdoc client's claim (SRCDOC_CLAIM): a request of its own, so
 * its client is the document's (Chrome reports its URL as empty until the
 * document is parsed)
 */
function srcdocClaim(event: FetchEvent, pathname: string): boolean {
	if (!pathname.includes(SRCDOC_CLAIM)) return false;
	const ref = controllerFor(pathname);
	const prefix = `${ref?.directory}${SRCDOC_CLAIM}/`;
	const token = pathname.slice(prefix.length);
	if (
		!ref ||
		!pathname.startsWith(prefix) ||
		(token !== '' && !isInlineToken(token))
	)
		return false;
	event.respondWith(
		(async () => {
			const source = await clients.get(event.clientId);
			if (
				source?.type === 'window' &&
				(source as WindowClient).frameType === 'nested' &&
				(source.url === '' || source.url.startsWith('about:srcdoc'))
			)
				claim(token, source.id);
			return new Response(null, { status: 204 });
		})(),
	);
	return true;
}

// just call stomp (./called.ts): the controllers that opted in
useDialers(() => [...controllers.values()]);

self.addEventListener('fetch', (event: FetchEvent) => {
	// just call stomp: a call of a controller that opted in is answered as
	// the navigation it stands for (./called.ts); for any other it is a
	// request like any other
	if (
		isCall(event.request) &&
		callable(unhomed(event.request.url), controllerFor)
	) {
		event.respondWith(answerCall(event));
		return;
	}
	dispatch(event);
});

async function answerCall(event: FetchEvent): Promise<Response> {
	const realURL = (url: string) => {
		// (a call a slot whose agent is gone sent back here, HOMED_SEGMENT:
		// unmarkHomed answers it with the route without the mark, which the
		// call page's fetch follows)
		url = unhomed(url);
		const ready = controllerFor(pathnameOf(url))?.ready;
		try {
			const real = ready?.realURL(url);
			return real && real !== url ? real : null;
		} catch (error) {
			return null;
		}
	};
	const called = await calledEvent(
		event,
		(url) => {
			const real = realURL(url);
			return real ? originOf(real) : null;
		},
		(url) => controllerFor(pathnameOf(unhomed(url)))?.directory,
		realURL,
	);
	if (!called)
		return new Response(null, { status: 403, statusText: 'Forbidden' });
	dispatch(called);
	// (a redirect to another origin of the controller's pool, a slot's or
	// the hub's, is told to the host as moved: leaveSlot, toHub)
	const ref = controllerFor(pathnameOf(unhomed(event.request.url)));
	return answerOf(
		called,
		realURL,
		(origin) => !!ref && proxyOrigins(ref.config).includes(origin),
		(routed, real) =>
			controllerFor(pathnameOf(unhomed(routed)))?.ready?.routeAs(
				'binary',
				real,
			) ?? null,
	);
}

let cachedScopePathname: string | null = null;
function scopePathname(): string {
	return (cachedScopePathname ??= new URL(self.registration.scope).pathname);
}

function isSourceKey(key: string): boolean {
	if (key.length !== 9) return false;
	for (let i = 0; i < 9; i++) {
		const c = key.charCodeAt(i);
		if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 122))) return false;
	}
	return true;
}

function sourceFetch(event: FetchEvent, pathname: string): boolean {
	const prefix = `${scopePathname()}${SOURCE_ROUTE}`;
	if (!pathname.startsWith(prefix)) return false;
	const key = pathname.slice(prefix.length);
	if (!isSourceKey(key)) return false;
	event.respondWith(matchScriptSource(key));
	return true;
}

function splitDispatchUrl(url: string): {
	origin: string;
	pathname: string;
	search: string;
} {
	const origin = fastCanonicalOrigin(url);
	if (origin !== null) {
		const i = origin.length;
		const len = url.length;
		if (i < len && url.charCodeAt(i) === 47) {
			let q = -1;
			let ok = true;
			for (let j = i; j < len; j++) {
				const c = url.charCodeAt(j);
				if (c === 35) {
					if (q === -1)
						return { origin, pathname: url.slice(i, j), search: '' };
					return {
						origin,
						pathname: url.slice(i, q),
						search: q + 1 === j ? '' : url.slice(q, j),
					};
				}
				if (c === 63) {
					if (q === -1) q = j;
					continue;
				}
				if (
					c <= 32 ||
					c >= 127 ||
					c === 34 ||
					(q === -1 && c === 37) ||
					c === 39 ||
					c === 60 ||
					c === 62 ||
					c === 92 ||
					c === 96 ||
					c === 123 ||
					c === 125
				) {
					ok = false;
					break;
				}
				if (q === -1 && c === 46 && url.charCodeAt(j - 1) === 47) {
					const next = j + 1 < len ? url.charCodeAt(j + 1) : 0;
					if (next === 0 || next === 47 || next === 63 || next === 35) {
						ok = false;
						break;
					}
					if (next === 46) {
						const after = j + 2 < len ? url.charCodeAt(j + 2) : 0;
						if (after === 0 || after === 47 || after === 63 || after === 35) {
							ok = false;
							break;
						}
					}
				}
			}
			if (ok) {
				if (q === -1) return { origin, pathname: url.slice(i), search: '' };
				return {
					origin,
					pathname: url.slice(i, q),
					search: q + 1 === len ? '' : url.slice(q),
				};
			}
		}
	}
	const parsed = new URL(url);
	return {
		origin: parsed.origin,
		pathname: parsed.pathname,
		search: parsed.search,
	};
}

function dispatch(event: FetchEvent) {
	const { origin, pathname, search } = splitDispatchUrl(event.request.url);
	if (callPage(event, pathname)) {
		seenCallPages.add(pathname);
		return;
	}
	const scope = scopePathname();
	// hold call page navigations while no controller has handshaked yet so
	// they do not fall through to a host 404 during SW activation/revive
	if (
		!controllers.size &&
		event.request.mode === 'navigate' &&
		event.request.method === 'GET' &&
		pathname.startsWith(scope) &&
		pathname.endsWith('.html')
	) {
		const isDefaultCallPage = pathname === `${scope}${DEFAULT_ASSETS.callPage}`;
		const isSeenCallPage = seenCallPages.has(pathname);
		if (
			Date.now() - reviveFrom < REVIVE_HOLD_MS ||
			isDefaultCallPage ||
			isSeenCallPage
		) {
			event.respondWith(
				heldCallPage(
					event,
					pathname,
					isDefaultCallPage || isSeenCallPage
						? Date.now() + REVIVE_HOLD_MS
						: undefined,
				),
			);
			return;
		}
	}
	// the host's own (SYNC_RELAY_ROUTE), which no controller's address is
	if (pathname.startsWith(`${scope}${SYNC_RELAY_ROUTE}/`)) return;
	if (syncProbe(event, pathname)) return;
	if (documentBundle(event, origin, pathname, search)) return;
	if (sourceFetch(event, pathname)) return;
	if (srcdocClaim(event, pathname)) return;
	noteRequest(event.request, event.clientId);
	const unmarked = unmarkHomed(event.request);
	if (unmarked) {
		event.respondWith(unmarked);
		return;
	}
	const linkScope = linkScopeOf(pathname);
	if (linkScope) {
		event.respondWith(
			isolatedScope(event.request, answerLink(event, linkScope), linkScope),
		);
		return;
	}
	let ref = controllerFor(pathname);
	// in the revive window an address whose controller has not answered yet
	// waits for it, before another controller could take it over as an orphan
	if (!ref && Date.now() - reviveFrom < REVIVE_HOLD_MS) {
		ref = closedFor(event.request, pathname);
		if (!ref && addressShaped(pathname)) {
			event.respondWith(heldForRevive(event, pathname));
			return;
		}
	}
	const answer = answerFor(event, pathname, ref);
	if (answer)
		event.respondWith(
			event.request.mode === 'navigate' ? lasting(event, answer) : answer,
		);
	// the site pool: a slot's navigation whose agent is gone
	else if (event.request.mode === 'navigate' && addressShaped(pathname))
		event.respondWith(unclaimed(event.request, pathname));
	// a route no controller takes, which the host must not read
	else if (sealedScope && addressShaped(pathname))
		event.respondWith(keptFromHost(event.request));
}

/**
 * A navigation's answer, whose body this worker goes on writing once it is
 * handed over (the rewriter streams the document): the event lasts until
 * the body is written. Chrome activates a waiting worker the moment the
 * active one has no event in progress, and stops the old one there and
 * then: a document it was still writing never ended, and its frame showed
 * nothing for good. A body that is a Blob is whole already and goes as it
 * is (blobResponses): the browser reads it, not this worker.
 */
function lasting(
	event: FetchEvent,
	answer: Promise<Response>,
): Promise<Response> {
	return answer.then((response) => {
		// (before its body is asked for: WebKit's getter makes the Blob a
		// stream this worker reads)
		if (
			blobResponses.has(response) ||
			response.type !== 'default' ||
			!response.body
		)
			return response;
		const { readable, writable } = new TransformStream<Uint8Array>();
		event.waitUntil(response.body.pipeTo(writable).catch(() => {}));
		return new Response(readable, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		});
	});
}

self.addEventListener('install', () => {
	self.skipWaiting();
});

// a new worker is new bytes, but not always a new rewriter: it keeps the
// rewrite cache when its generation is the same (a deploy that touched the
// demo or the infra, not the rewriter), so a revisit after it comes back
// warm, and drops it when the generation differs, so the last rewriter's
// output is never served (adopt). A dev build bakes in no generation (its
// rewriter can change without the commit changing, so the generation could
// not be trusted): the cache falls back to the build in its key and is
// dropped on every activation, as it was before.
const claimClients = (): Promise<void> => {
	const sw = self.serviceWorker;
	if (sw && sw.state !== 'activating' && sw.state !== 'activated')
		return Promise.resolve();
	if (self.registration?.active && sw && self.registration.active !== sw)
		return Promise.resolve();
	return self.clients.claim().catch((error) => {
		// Unregistering (e.g. switching to Workers/Remote mode) or a newer
		// worker superseding this one mid-activate makes claim() reject with
		// InvalidStateError; ignore that benign race so activate still settles.
		if (
			error &&
			typeof error === 'object' &&
			(error as { name?: string }).name === 'InvalidStateError'
		)
			return;
		throw error;
	});
};

self.addEventListener('activate', (event: ExtendableEvent) => {
	reviveFrom = Date.now();
	event.waitUntil(
		Promise.all([
			claimClients(),
			REWRITE_GENERATION
				? new RewriteCache().adopt(REWRITE_GENERATION)
				: new RewriteCache().clear(),
			sweepBundles().catch(() => {}),
		]),
	);
});

// This script only runs again when the worker was terminated and restarted.
// Nothing in `controllers` survived, so ask every client to re-register, as
// soon as the script has run: whatever woke the worker (a navigation, a
// host's call) waits for that handshake. A controller whose own handshake
// woke the worker takes the revive while it waits for that handshake's
// hello and finds it is the same run (src/controller/index.ts), so an early
// revive asks nothing twice. (It went out 100 ms later, and every load
// after Chrome stopped an idle worker waited for it.)
setTimeout(async () => {
	try {
		for (const client of await self.clients.matchAll({
			includeUncontrolled: true,
		})) {
			try {
				client.postMessage({
					[SW_REVIVE]: { instance: INSTANCE } satisfies ReviveMessage,
				});
			} catch {
				// client navigated away or closed
			}
		}
	} catch {
		// clients unavailable during worker teardown
	}
}, 0);
