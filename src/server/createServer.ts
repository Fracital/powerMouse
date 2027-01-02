import {
	BareCompatibleClient,
	type ProxyTransport,
} from '@mercuryworkshop/proxy-transports';
import { IDBPDatabase } from 'idb';
import type { AdblockInit, SiteShields } from '../blocker/types';
import type GenericCodec from '../Codecs';
import {
	assetName,
	Assets,
	Config,
	ConfigCodec,
	generateConfigCodecKey,
	parseConfig,
	sealedFromHost,
	validConfigCodecKey,
} from '../config';
import type { IsolationEngine } from '../isolation';
import { registrableDomain, siteOf, workerKindPartition } from '../partition';
import { usePasskeysRemote } from '../passkeys/authenticator';
import { checkProfile, realmProfile } from '../profile';
import { isDocumentKind, parseRoutedURL, proxyOrigins } from '../routeURL';
import StompURL from '../StompURL';
import { openStoreDB } from '../storeDB';
import { getPublicSuffix } from '../suffix';
import { ECHO_ROUTE, SEALER_ROUTE, SEALER_SOURCE } from '../transport/messages';
import type {
	HostReload,
	RequestInfo,
	RequestRule,
} from '../transport/messages';
import { networkPartitionName } from '../transport/networkPartition';
import { fastCanonicalHost, fastCanonicalOrigin } from '../urlShape';
import {
	contextText,
	linkRoute,
	parseLinkRoute,
	type VisitedContext,
} from '../visited';
import { heldModules, moduleOf } from '../wasm/thread';
import { Blocker, registerBlocker, type BlockerLike } from './blocker';
import { HttpCache, memoryCache } from './cache';
import {
	CACHE_SECRET_KEY,
	keepCacheSecretWith,
	newCacheSecret,
	renewCacheSecret,
	useCacheSecret,
} from './cacheMarks';
import { warmClientHints } from './clientHints';
import Cookies, { openCookies, openJarDB, registerCookies } from './Cookies';
import { DnrHost } from './dnr';
import { errorReportScript, hostErrorPage } from './errorPage';
import { extensionRegistry } from './extensions/registry';
import { extensionTransport } from './extensions/serve';
import {
	forgetHsts,
	forgetHstsOfSite,
	hstsUpgrades,
	hstsURL,
	ipLiteral,
	useHstsRemote,
} from './hsts';
import { registerIntegrityLoads } from './integrityLoads';
import { RemoteJar, type JarPort } from './jarDB';
import { registerKeptLoads } from './keptLoads';
import { registerMediaLoads } from './mediaLoads';
import { registerPermissionRoute, usePermissionsRemote } from './permissions';
import type { ExtensionsServe, RemoteExtensions } from './remoteExtensions';
import { dedicatedOwnerOf } from './requestClients';
import { RewriteCache } from './rewriteCache';
import type { RewritePool } from './rewritePool';
import {
	clientShieldsHostOf,
	clientTopSiteOf,
	registerRewrites,
} from './rewrites';
import Router, { json } from './Router';
import { serviceWorkers } from './serviceWorkers';
import { ShieldsStore } from './shields';
import {
	forgetSiteStorage,
	openStorage,
	openStorageDB,
	registerStorage,
	StorageHosts,
} from './Storage';
import { registerXhr } from './Sync';
import { knowSyncFrozen } from './syncFrozen';
import { addWindowRoutes } from './windowURLs';

export interface StompServer {
	router: Router;
	/** turn a URL into the proxied URL a frame should navigate to */
	route(url: string): string;
	/**
	 * drop every entry of the HTTP cache and the rewrite cache (a no-op when
	 * they are off), and every host HSTS keeps (src/server/hsts.ts), as
	 * Chrome's clearing of the whole cache drops its HSTS state
	 */
	clearCache(): Promise<void>;
	/** the host page was reloaded: what it restores takes that cache mode (rewrites.ts) */
	hostReloaded(mode: HostReload): void;
	/** the next navigation to this routed URL is a history step (rewrites.ts historySteps) */
	historyStepped(url: string): void;
	/** the next navigation to this routed URL is a hard reload (rewrites.ts hardReloads) */
	hardReloaded(url: string): void;
	/** the cookie jar, for the host's cookies API */
	cookies: Cookies;
	/**
	 * Clear every virtualized store of a site on the proxy origin (the "Forget
	 * me when I close this site" shield): its localStorage, sessionStorage,
	 * IndexedDB and Cache Storage (src/server/Storage.ts), and what HSTS
	 * keeps of its hosts and in its partitions (src/server/hsts.ts). The
	 * cookie jar is cleared through `cookies`.
	 */
	forgetStorage(origin: string): Promise<void>;
	/** replace the host's request rules */
	setRules(rules: RequestRule[]): void;
	/** the real URL of a routed one; the input when it is not routed */
	realURL(routed: string): string;
	/** the route kind and real URL of a routed one, and the codec its kind and URL are written in, or null */
	routeOf(
		routed: string,
	): { resource: string; url: string; codec: GenericCodec } | null;
	/** the codec of this controller's routes */
	codec: GenericCodec;
	/** the routed URL of a real one under a route kind (`binary`, `sw:<version>`) */
	routeAs(kind: string, url: string): string;
	/**
	 * the built-in blocker, unless the host turned it off (docs/adblock.md);
	 * a slot of the site pool asks the hub's worker's
	 * (src/server/remoteBlocker.ts)
	 */
	blocker?: BlockerLike;
	/**
	 * Change the built-in blocker's lists at runtime (the controller's `adblock`
	 * RPC, from the demo's Filter Lists editor): the engine is rebuilt in place
	 * and keeps serving the old lists until the new ones compile. `force`
	 * re-fetches even unchanged lists (the "Update lists" button). A no-op when
	 * the host turned the blocker off (there is no engine to reload).
	 */
	reloadBlocker(init: AdblockInit | null, force?: boolean): Promise<void>;
	/** the per-site shields the controller set (src/server/shields.ts) */
	shields: ShieldsStore;
	/** the extensions' declarativeNetRequest rules (src/server/dnr.ts, the controller's `dnr` RPC) */
	dnr: DnrHost;
	/** what a slot's worker of the site pool is answered for its documents' content scripts (src/server/remoteExtensions.ts) */
	extensionsServe?: ExtensionsServe;
	/** replace the per-site shields allowlist (the controller's `shields` RPC) */
	setShields(list: SiteShields[], seed?: number): void;
	/** the context and real URL of a link route (src/visited.ts), or null */
	linkOf(routed: string): { context: VisitedContext; url: URL } | null;
	/** the link route of `url` for a link in a document of `context` */
	linkRoute(context: VisitedContext, url: URL): string;
	/** the key of this server's codec (the site pool hands the host's to every slot's worker) */
	codecKey: string;
	/**
	 * the top-level site (`https://example.com`) of a service worker client
	 * of this controller, as its requests are judged by, or null when the
	 * worker cannot tell (rewrites.ts clientTopSiteOf)
	 */
	topSiteOf(client: string): Promise<string | null>;
	/**
	 * the host whose per-site shields govern a service worker client of this
	 * controller (its tab's top-level page's), or null when the worker
	 * cannot place it (rewrites.ts clientShieldsHostOf)
	 */
	shieldsHostOf(client: string): Promise<string | null>;
	/**
	 * the wss: URL a WebSocket to a ws: URL goes to under HSTS, or null (the
	 * controller's `hsts` call, src/server/hsts.ts)
	 */
	hstsSocket(asked: {
		url: string;
		origin?: string;
		partitionKey?: string;
		client?: string;
	}): Promise<string | null>;
}

/** the public suffix of a host, private registries counted, as Chrome's sites have it */
export const publicSuffix = (host: string) => getPublicSuffix(host, true);

/**
 * What the controllers of one scope share: a controller is a tab, not a
 * browser, so two host tabs on one scope see the same cookies, the same
 * cache and the same storage partitions. Opened once per scope; the servers
 * register their own routes over the shared instances.
 */
interface SharedStores {
	cookies: Cookies;
	cache: HttpCache;
	/** the rewriter's output for scripts, kept with the HTTP cache */
	rewrites: RewriteCache;
	storage: StorageHosts;
}

const ignore = () => {};
const WHOAMI_ROUTE = /^\/whoami$/;
const ECHO_ROUTE_RE = new RegExp(`^/${ECHO_ROUTE}/`);
const SEALER_ROUTE_RE = new RegExp(`^/${SEALER_ROUTE}$`);
const METHOD_NOT_ALLOWED_INIT: ResponseInit = { status: 405 };
const SEALER_INIT: ResponseInit = {
	headers: { 'content-type': 'text/javascript' },
};
const REGEX_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const REGEX_ESCAPE_TEST_RE = /[.*+?^${}()|[\]\\]/;

const shared = new Map<string, Promise<SharedStores>>();

/**
 * The blocker of a scope (docs/adblock.md): one engine for every controller
 * of the scope that asks for the same lists, fetching through the transport
 * of whichever controller registered last (the earlier one's tab may be gone)
 */
interface BlockerEntry {
	blocker: Blocker;
	bare: BareCompatibleClient;
	/** the newest controller's rewrite workers (Blocker's engine builds) */
	pool?: RewritePool;
}
const blockers = new Map<string, BlockerEntry>();

/** a blocker of the `blockers` map is keyed by its scope and everything that
 * shapes its engine, so controllers of one scope asking for the same lists
 * share one, and a runtime list change (reloadBlocker) re-keys it */
function blockerKey(scope: string, init: AdblockInit): string {
	return JSON.stringify([
		scope,
		init.lists,
		init.resources,
		init.engine ?? '',
		init.refreshMs,
		init.snapshot ?? '',
		init.cosmetic !== false,
	]);
}

function sharedBlocker(
	scope: string,
	init: AdblockInit,
	bare: BareCompatibleClient,
	pool: RewritePool | undefined,
): Blocker {
	const key = blockerKey(scope, init);
	let entry = blockers.get(key);
	// one that never got an engine (no module, no list fetched) is tried
	// again by the next controller to shake hands
	if (!entry || entry.blocker.failed) {
		const holder = { bare, pool } as BlockerEntry;
		// the module is this thread's, handed over with the handshake and
		// compiling behind it (src/wasm/thread.ts)
		holder.blocker = new Blocker(
			init,
			(url) => holder.bare.fetch(url, { redirect: 'follow' }),
			() => heldModules().then(() => moduleOf('blocker')),
			// the newest controller's rewrite workers, while they serve
			() => (holder.pool?.live ? holder.pool : undefined),
		);
		entry = holder;
		blockers.set(key, entry);
	} else {
		entry.bare = bare;
		entry.pool = pool ?? entry.pool;
	}
	return entry.blocker;
}

/**
 * Change a scope's blocker lists at runtime (the demo's Filter Lists editor,
 * docs/adblock.md): the engine is rebuilt in place, so the request path that
 * holds this Blocker keeps working, and the `blockers` map is re-keyed to the
 * new lists so a later controller of the scope with the same lists reuses it.
 */
function reconfigureBlocker(
	scope: string,
	blocker: Blocker,
	init: AdblockInit,
	force: boolean,
): Promise<void> {
	for (const [key, entry] of blockers)
		if (entry.blocker === blocker) {
			blockers.delete(key);
			blockers.set(blockerKey(scope, init), entry);
			break;
		}
	return blocker.reconfigure(init, force);
}

/** the site pool: the host's jar as this worker asks it (src/server/jarDB.ts) */
let remoteJar: RemoteJar | undefined;

function sharedStores(scope: string, jar?: JarPort): Promise<SharedStores> {
	// every handshake's port, the newest asked first (RemoteJar)
	if (jar) {
		(remoteJar ??= new RemoteJar()).bind(jar);
		usePermissionsRemote(remoteJar);
		usePasskeysRemote(remoteJar);
		useHstsRemote(remoteJar);
	}
	let stores = shared.get(scope);
	if (!stores) {
		const pending = (async () => ({
			cookies: await openCookies(publicSuffix, jar ? remoteJar : undefined),
			cache: new HttpCache(),
			rewrites: new RewriteCache(),
			storage: await openStorage(),
		}))();
		// a failure to open is not kept: the next server tries again
		pending.catch(() => {
			if (shared.get(scope) === pending) shared.delete(scope);
		});
		shared.set(scope, pending);
		stores = pending;
	}
	return stores;
}

let configDB: Promise<IDBPDatabase> | undefined;

/**
 * The worker's own settings: the codec keys, the codec of every address it
 * served, the cache marks' secret. One connection serves every caller; it is
 * closed for whoever upgrades the database, and the next caller opens another.
 */
export function openConfigDB(): Promise<IDBPDatabase> {
	if (configDB) return configDB;
	const opened = openStoreDB('stompConfig', 1, {
		upgrade: (db) => {
			db.createObjectStore('consts');
		},
		blocking: () => {
			if (configDB !== opened) return;
			configDB = undefined;
			opened.then((db) => db.close(), ignore);
		},
		terminated: () => {
			if (configDB === opened) configDB = undefined;
		},
	});
	configDB = opened;
	opened.catch(() => {
		if (configDB === opened) configDB = undefined;
	});
	return opened;
}

/**
 * Open the databases every handshake's server reads, from the worker's
 * start: the browser starts the worker (and runs this) while it fetches the
 * page that registers a controller, and the first handshake comes 20 to 60
 * ms later. A slot of the site pool asks the host's jar, so the jar is
 * opened by the handshake instead (createServer).
 */
export function openDatabasesEarly() {
	openConfigDB().catch(() => {
		// the handshake opens it again and reports why
	});
	openStorageDB().catch(ignore);
}

// a secret of the cache marks drawn again is kept with the others
keepCacheSecretWith(async (secret) =>
	(await openConfigDB()).put('consts', secret, CACHE_SECRET_KEY),
);

const CODECS: ConfigCodec[] = ['generic', 'xor', 'aes', 'base64', 'siv'];
const isCodec = (c: string): boolean =>
	c === 'generic' ||
	c === 'xor' ||
	c === 'aes' ||
	c === 'base64' ||
	c === 'siv';

/** what the worker remembers about an address: `controller:<address>` rows */
interface AddressRecord {
	codec: ConfigCodec;
	/** a slot of the site pool: the hub's origin (Config.sites), which shows the address's documents once its agent is gone */
	hub?: string;
	/** when the row was written, so the oldest go first */
	at: number;
}
/** how many addresses a scope remembers (a host that passes no id adds one per load) */
const ADDRESS_ROWS = 64;
/** the segment an address adds to its scope */
const isAddressSegment = (key: string, start: number): boolean => {
	const end = key.length - 1;
	const len = end - start;
	if (len < 1 || len > 32 || key.charCodeAt(end) !== 47) return false;
	for (let i = start; i < end; i++) {
		const c = key.charCodeAt(i);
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

/**
 * The codec of the controller that was (or is) registered at `directory`,
 * remembered when its server was created, so a routed URL whose controller
 * is gone can be handed to a live controller of the same codec. Undefined
 * for an address this worker never served (or has since forgotten).
 */
export async function addressCodec(
	directory: string,
): Promise<ConfigCodec | undefined> {
	const db = await openConfigDB();
	const record: AddressRecord | undefined = await db.get(
		'consts',
		`controller:${directory}`,
	);
	return record && isCodec(record.codec) ? record.codec : undefined;
}

/** a slot's config: the origin of its hub's controller (SitesConfig.home) */
export function slotHome(config: Config): string | undefined {
	return config.sites?.home ?? config.sites?.hub;
}

/**
 * Whether a controller of a codec whose routes are kept from the host
 * (sealedFromHost) was ever registered with this worker's database: its key
 * is kept from the first one on, so a worker that starts again knows it
 * before any controller is back
 */
export async function servedSealedCodec(): Promise<boolean> {
	const db = await openConfigDB();
	for (const codec of CODECS)
		if (
			sealedFromHost(codec) &&
			(await db.get('consts', `codecKey:${codec}`)) !== undefined
		)
			return true;
	return false;
}

/**
 * The site pool: the hub's origin of the agent that was (or is) registered
 * at `directory` on this slot's origin, undefined for any other address
 */
export async function addressHub(
	directory: string,
): Promise<string | undefined> {
	const db = await openConfigDB();
	const record: AddressRecord | undefined = await db.get(
		'consts',
		`controller:${directory}`,
	);
	return typeof record?.hub === 'string' ? record.hub : undefined;
}

/** a regexp source matching exactly `text` */
const exact = (text: string) =>
	`^\\/${REGEX_ESCAPE_TEST_RE.test(text) ? text.replace(REGEX_ESCAPE_RE, '\\$&') : text}$`;

/**
 * The bundles a page or worker loads, answered under the address as well:
 * a worker of the build before addresses built them under the controller's
 * directory, so a shell it produced for a new controller asks for
 * `/stomp/<id>/injectDocument.js`; this worker sends that to the scope's
 * file instead of letting it fall to the host's 404.
 */
function registerAssets(router: Router, scope: string, assets?: Assets) {
	for (const key of [
		'injectDocument',
		'injectDocumentFull',
		'injectWorker',
		'injectWorkerFull',
		'transportWorker',
		'rewriterLib',
	] as const) {
		const name = assetName(assets, key);
		router.routes.set(new RegExp(exact(name)), () =>
			Response.redirect(`${location.origin}${scope}${name}`, 307),
		);
	}
}

export default async function createServer(
	config: Config,
	transport: ProxyTransport,
	log?: (info: RequestInfo) => void,
	/** the controller's rewrite workers, when it started any */
	pool?: RewritePool,
	/** the built-in blocker's lists, unless the host turned it off */
	adblock?: AdblockInit,
	/** the site pool: the host's worker's codec key, which this worker takes */
	givenKey?: string,
	/** the site pool: the host's cookie jar, asked over this port */
	jar?: JarPort,
	/** a slot of the site pool: the hub's worker's blocker, instead of an engine of this worker's */
	remoteBlocker?: BlockerLike,
	/** asks the controller's document what the browser makes of cross-origin isolation (src/isolation.ts IsolationEngine) */
	askIsolationEngine?: () => Promise<IsolationEngine | null>,
	/** asks the controller's document for a blob: URL it minted (src/server/rewrites.ts learnBlobsReadable) */
	askBlobProbe?: () => Promise<string | null>,
	/** tells the controller a page that is isolated natively is shown without isolation (Rewriter.isolationWanted) */
	tellIsolationWanted?: (client: string) => void,
	/** tells the controller a document was served with the proxy's Document-Isolation-Policy (Rewriter.apartServed) */
	tellApartServed?: () => void,
	/** asks the controller's document whether a waiting page stops this worker (./syncFrozen.ts) */
	askSyncFreezes?: () => Promise<boolean | null>,
	/** a slot of the site pool: the hub's worker's extensions, whose content scripts its documents run (src/server/remoteExtensions.ts) */
	remoteExtensions?: RemoteExtensions,
): Promise<StompServer> {
	// a worker keeps one profile's stores (src/profile.ts): a controller
	// of another would read and write them as its own
	if (checkProfile(config.profile) !== realmProfile())
		throw new Error(
			`This service worker keeps the stores of profile ${JSON.stringify(realmProfile())}, not of ${JSON.stringify(config.profile ?? '')}: register it as serviceWorker.js?profile=${config.profile ?? ''}`,
		);
	// the jar opens beside the codec's transaction (sharedStores takes it)
	if (!jar) openJarDB().catch(ignore);
	const db = await openConfigDB();

	const tx = db.transaction('consts', 'readwrite');
	const store = tx.objectStore('consts');

	// an IndexedDB transaction commits during any other await, so nothing
	// but the store may be awaited until tx.done
	let newKey = false;
	// (a key of the xor codec before docs/codec.md is none of today's: its
	// routes showed most of the URL, and a new one is drawn in its place)
	if (
		givenKey !== undefined &&
		(await store.get(`codecKey:${config.codec}`)) !== givenKey
	) {
		await store.put(givenKey, `codecKey:${config.codec}`);
		newKey = true;
	} else if (
		!validConfigCodecKey(
			config.codec,
			await store.get(`codecKey:${config.codec}`),
		)
	) {
		await store.put(
			generateConfigCodecKey(config.codec),
			`codecKey:${config.codec}`,
		);
		newKey = true;
	}

	const codecKey = await store.get(`codecKey:${config.codec}`);
	// the secret the memory cache's site marks are drawn from (cacheMarks.ts)
	let cacheSecret: unknown = await store.get(CACHE_SECRET_KEY);
	if (typeof cacheSecret !== 'string') {
		cacheSecret = newCacheSecret();
		await store.put(cacheSecret, CACHE_SECRET_KEY);
	}
	// the address's codec outlives the controller (see addressCodec); the
	// scope keeps the newest ADDRESS_ROWS of them
	const hub = slotHome(config);
	await store.put(
		hub
			? { codec: config.codec, at: Date.now(), hub }
			: { codec: config.codec, at: Date.now() },
		`controller:${config.directory}`,
	);
	const scopeKey = `controller:${config.scope}`;
	// every key under the scope's prefix (U+FFFF sorts after any id character)
	const range = IDBKeyRange.bound(
		scopeKey,
		`${scopeKey}${String.fromCharCode(0xffff)}`,
	);
	const keys = (await store.getAllKeys(range)) as string[];
	const records = (await store.getAll(range)) as AddressRecord[];
	const rows: { key: string; at: number }[] = [];
	const prefixLen = scopeKey.length;
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (isAddressSegment(key, prefixLen)) {
			rows.push({ key, at: records[i]?.at ?? 0 });
		}
	}
	if (rows.length > ADDRESS_ROWS) {
		rows.sort((a, b) => a.at - b.at);
		const excess = rows.length - ADDRESS_ROWS;
		for (let i = 0; i < excess; i++) await store.delete(rows[i].key);
	}

	await tx.done;
	useCacheSecret(cacheSecret);

	// routed URLs change with the key; nothing cached is reachable anymore
	if (newKey) {
		await new HttpCache().clear();
		memoryCache.clear();
		await new RewriteCache().clear();
	}

	const init = parseConfig(config, codecKey);
	const stores = await sharedStores(init.scope, jar);

	const router = new Router(init.directory);
	const scopePrefix = `${location.origin}${init.scope}`;
	const directoryPrefix = `${location.origin}${init.directory}`;
	const linkOf = (routed: string) =>
		parseLinkRoute(routed, init.codec, scopePrefix, publicSuffix);
	const realURL = (routed: string): string => {
		// with the site pool a route is this origin's or another of the
		// proxy's (the hub's, a slot's: proxyOrigins), which a host reads off
		// a frame of the pool
		const origin =
			proxyOrigins(init).find((other) =>
				routed.startsWith(`${other}${init.scope}`),
			) ?? location.origin;
		// a link's route stands for its URL as a document's does
		const link = parseLinkRoute(
			routed,
			init.codec,
			`${origin}${init.scope}`,
			publicSuffix,
		);
		if (link) return link.url.href;
		try {
			return parseRoutedURL(
				routed,
				init.codec,
				`${origin}${init.directory}`,
			).url.toString();
		} catch (error) {
			return routed;
		}
	};
	// the real URLs of this controller's documents, for the change notes of
	// the jar and the stores (windowURLs.ts)
	addWindowRoutes(init.directory, (url) => {
		if (!url.startsWith(scopePrefix)) return undefined;
		// a link's route stands for its document's URL (src/visited.ts)
		const link = linkOf(url);
		if (link) return link.url.href;
		if (!url.startsWith(directoryPrefix)) return undefined;
		try {
			const { resource, url: real } = parseRoutedURL(
				url,
				init.codec,
				directoryPrefix,
			);
			// a document's route names the URL its client is of; any other
			// (a document the page made, served from its shell) is read as
			// no route
			return isDocumentKind(resource) ? real.url.href : null;
		} catch (error) {
			return null;
		}
	});
	// a routing error on a document: the host's page when it has one
	router.errorPage = (request, status, message, context) =>
		hostErrorPage(
			init,
			{
				url: realURL(request.url),
				status,
				error: message,
				kind: 'routing',
			},
			{ client: context?.clientId },
		);
	router.errorReport = (request, context) =>
		errorReportScript(realURL(request.url), context?.clientId);

	const cookies = registerCookies(router, stores.cookies);
	const cache = config.cache === false ? undefined : stores.cache;
	warmStores(cache, config.serviceWorkers !== false);
	const rewrites = config.cache === false ? undefined : stores.rewrites;
	// a page asks who it is (its service worker client id) and reports it to
	// the host, so the host can attribute requests to frames
	router.routes.set(WHOAMI_ROUTE, (request, url, context) =>
		json(200, context?.clientId ?? null),
	);
	registerAssets(router, init.scope, init.assets);
	// a worker's questions about its site's permissions and devices, as the
	// site its route names (its partition's top, else its own origin)
	registerPermissionRoute(router, (url) => {
		try {
			const { pathname, protocol } = new URL(url);
			if (
				(protocol !== 'http:' && protocol !== 'https:') ||
				!pathname.startsWith(init.directory)
			)
				return null;
			const kindEnd = pathname.indexOf('/', init.directory.length);
			const kind =
				kindEnd === -1
					? pathname.slice(init.directory.length)
					: pathname.slice(init.directory.length, kindEnd);
			const partition = workerKindPartition(kind, init.codec);
			const target = partition ? partition.slice(1) : realURL(url);
			return fastCanonicalOrigin(target) ?? new URL(target).origin;
		} catch (error) {
			return null;
		}
	});
	// a body as the type the path names (messages.ts ECHO_ROUTE)
	router.routes.set(ECHO_ROUTE_RE, async (request, url) => {
		if (request.method !== 'POST')
			return new Response(null, METHOD_NOT_ALLOWED_INIT);
		const rawType = url.slice(ECHO_ROUTE.length + 2);
		let type = 'text/plain';
		if (rawType.includes('%')) {
			try {
				type = decodeURIComponent(rawType);
			} catch (error) {
				// not a type: plain text
			}
		} else {
			type = rawType;
		}
		return new Response(await request.arrayBuffer(), {
			headers: { 'content-type': type, 'cache-control': 'no-store' },
		});
	});
	// the sealed copies' worker, for a document whose policy refuses one
	// from a blob: URL (messages.ts)
	router.routes.set(
		SEALER_ROUTE_RE,
		() => new Response(SEALER_SOURCE, SEALER_INIT),
	);
	let blocker: BlockerLike | undefined = !adblock
		? undefined
		: (remoteBlocker ??
			sharedBlocker(
				init.scope,
				adblock,
				new BareCompatibleClient(transport),
				pool,
			));
	const shields = new ShieldsStore();
	// the scope's extensions (docs/extensions.md): their origins are answered
	// from the package store, beneath everything the request path does, and
	// chrome.cookies is the scope's jar; their declarativeNetRequest rules
	// are installed into this server's DnrHost
	extensionRegistry.cookies = cookies;
	const dnr = new DnrHost();
	// a dedicated worker's requests are its document's tab's
	dnr.ownerOf = dedicatedOwnerOf;
	extensionRegistry.attachDnr(dnr);
	const { route, setRules, setBlocker, ...told } = registerRewrites(
		router,
		init,
		cookies,
		extensionTransport(transport, extensionRegistry),
		cache,
		log,
		rewrites,
		pool,
		blocker,
		!adblock?.byDefault,
		shields,
		stores.storage,
		askIsolationEngine,
		askBlobProbe,
		tellIsolationWanted,
		tellApartServed,
		dnr,
		extensionRegistry,
		remoteExtensions,
	);
	registerBlocker(router, () => blocker);
	registerStorage(router, stores.storage, init.codec);
	registerMediaLoads(router);
	registerKeptLoads(router);
	registerIntegrityLoads(router);
	// whether a page's synchronous request reaches the worker, as an earlier
	// worker learned it (Sync.ts reached)
	let syncKnown: boolean | undefined;
	try {
		const known: unknown = await db.get('consts', 'syncAnswers');
		if (typeof known === 'boolean') syncKnown = known;
	} catch (error) {
		// not known yet
	}
	registerXhr(router, init.codec, syncKnown, (value) =>
		openConfigDB()
			.then((store) => store.put('consts', value, 'syncAnswers'))
			.catch(ignore),
	);
	// and whether a waiting page stops this worker, as an earlier one heard
	if (askSyncFreezes) {
		let frozenKnown: boolean | undefined =
			(globalThis as Record<string, unknown>).__stompSyncFrozen === true
				? true
				: undefined;
		if (frozenKnown === undefined) {
			try {
				const known: unknown = await db.get('consts', 'syncFrozen');
				if (typeof known === 'boolean') frozenKnown = known;
			} catch (error) {
				// not known yet
			}
		}
		knowSyncFrozen(frozenKnown, askSyncFreezes, (value) =>
			openConfigDB()
				.then((store) => store.put('consts', value, 'syncFrozen'))
				.catch(ignore),
		);
	}

	return {
		router,
		route,
		get blocker() {
			return blocker;
		},
		shields,
		dnr,
		setShields: (list, seed) => shields.set(list, seed),
		reloadBlocker: async (next, force = false) => {
			if (next === null) {
				blocker = undefined;
				setBlocker(undefined, false);
				return;
			}
			if (blocker instanceof Blocker) {
				setBlocker(blocker, !next.byDefault);
				await reconfigureBlocker(init.scope, blocker, next, force);
				return;
			}
			blocker =
				remoteBlocker ??
				sharedBlocker(
					init.scope,
					next,
					new BareCompatibleClient(transport),
					pool,
				);
			setBlocker(blocker, !next.byDefault);
			await blocker.settled(true);
		},
		cookies,
		forgetStorage: async (origin) => {
			await forgetSiteStorage(origin, stores.storage);
			try {
				const domain = registrableDomain(
					fastCanonicalHost(origin) ?? new URL(origin).hostname,
					publicSuffix,
				);
				await forgetHstsOfSite(domain, (host) =>
					registrableDomain(host, publicSuffix),
				);
			} catch (error) {
				// not an origin: no site to forget
			}
		},
		clearCache: async () => {
			memoryCache.clear();
			await cache?.clear();
			await rewrites?.clear();
			await forgetHsts();
			// and what the renderer keeps under the sites' marks is no later
			// document's (natively the renderers' memory caches go too)
			await renewCacheSecret();
		},
		setRules,
		// (the controller's word of reloads and history steps)
		...told,
		realURL,
		codec: init.codec,
		routeOf: (routed) => {
			try {
				const { resource, url } = parseRoutedURL(
					routed,
					init.codec,
					directoryPrefix,
				);
				return { resource, url: url.toString(), codec: init.codec };
			} catch (error) {
				return null;
			}
		},
		routeAs: (kind, url) =>
			`${directoryPrefix}${kind}/${new StompURL(url, init.codec, directoryPrefix).encode()}`,
		linkOf,
		topSiteOf: (client) => clientTopSiteOf(client, init.directory, init.codec),
		shieldsHostOf: (client) =>
			clientShieldsHostOf(client, init.directory, init.codec),
		hstsSocket: async ({ url, origin, partitionKey, client }) => {
			let target: URL;
			try {
				target = new URL(url);
			} catch (error) {
				return null;
			}
			if (target.protocol !== 'ws:' || ipLiteral(target.hostname)) return null;
			// the socket's network partition, as a subresource's of its
			// document (rewrites.ts partitionsOf): the top-level site its
			// client is judged by, else the document's own, and whether the
			// document is cross-site to it or in a partition
			let frame: string | null = null;
			try {
				if (origin && origin !== 'null') frame = siteOf(origin, publicSuffix);
			} catch (error) {
				// no origin: a context of no site
			}
			const top =
				partitionKey ??
				(client
					? await clientTopSiteOf(client, init.directory, init.codec)
					: null) ??
				frame;
			const partition = networkPartitionName(
				top,
				frame,
				partitionKey !== undefined,
			);
			return (await hstsUpgrades(partition, target.hostname))
				? hstsURL(target).href
				: null;
		},
		codecKey,
		linkRoute: (context, url) =>
			linkRoute(
				scopePrefix,
				init.codec,
				contextText(context, publicSuffix),
				url,
			),
	};
}

/**
 * Start the reads a request makes once per worker start, so that they run
 * side by side now rather than one after another in the first navigation's
 * way to the network: the emulated service workers' registrations (does
 * one control the page), the client hints' stores and the HTTP cache's.
 * Each is the same promise the request then waits on; a failure is left
 * to it.
 */
function warmStores(cache: HttpCache | undefined, workers: boolean) {
	const reads: Promise<unknown>[] = [warmClientHints()];
	if (workers) reads.push(serviceWorkers.any());
	if (cache) reads.push(cache.warm());
	for (const read of reads) read.catch(ignore);
}
