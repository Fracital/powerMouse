import { decodeBase64Strict, encodeBase64 } from './base64';
import GenericCodec from './Codecs';
import { assetName, type Assets, type Config } from './config';
import {
	CACHE_MARK,
	isMarkedKind,
	realmCacheMark,
	splitCacheMark,
} from './memoryMark';
import { splitIntegrityMark } from './sri';
import StompURL, { openFragment, sealedFragmentText } from './StompURL';
import { fastPathnameOf, withQuery } from './urlShape';
import {
	BUILD,
	CORE,
	DOCUMENT,
	DOCUMENT_FULL,
	LIBRARY,
	WORKER,
	WORKER_FULL,
} from './version';
import { decodeLinkRoute, LINK_SEGMENT } from './visited';

export { openFragment, sealedFragmentText };

export const ROUTE_PROTOCOLS = ['http:', 'https:', 'file:'];

function isRouteProtocol(protocol: string): boolean {
	return protocol === 'https:' || protocol === 'http:' || protocol === 'file:';
}

/**
 * blob: URLs name the origin of the realm that made them, which is the
 * proxy's. The page is shown them under its real origin (the ObjectURL
 * module), so everything the page hands back is mapped to the proxy's form
 * here, where every URL a page gives an API passes. Set once per inject
 * bundle by the client; the service worker never sees a blob: URL. A blob:
 * URL of another real origin stays as it is and does not resolve, as the
 * browser refuses a blob: URL across origins.
 *
 * A page of the proxy's own origin (proxy-ception, docs/proxyception.md)
 * would have the two forms alike, and every blob: URL of the real origin
 * (the host's, another site's private copies) would resolve for it as one
 * it was shown. So its form differs in the UUID instead: each hex digit
 * but the version's is flipped by a stream drawn from the codec's key
 * (`flip`, its own inverse), and a URL of the browser's form it hands back
 * names a Blob that is not there, as another origin's does.
 */
let blobOrigins: {
	page: string;
	proxy: string;
	pagePrefix: string;
	proxyPrefix: string;
	flip?: string;
} | null = null;

export function setBlobOrigins(page: string, proxy: string, key = '') {
	blobOrigins =
		page !== proxy
			? {
					page,
					proxy,
					pagePrefix: `blob:${page}/`,
					proxyPrefix: `blob:${proxy}/`,
				}
			: key && page
				? {
						page,
						proxy,
						pagePrefix: `blob:${page}/`,
						proxyPrefix: `blob:${proxy}/`,
						flip: key,
					}
				: null;
}

/** what setBlobOrigins took, `[page, proxy]` and the key of a page of the proxy's origin, or null (the rewriter library is told them per call) */
export function blobOriginPair(): [string, string, string?] | null {
	if (!blobOrigins) return null;
	const { page, proxy, flip } = blobOrigins;
	return flip ? [page, proxy, flip] : [page, proxy];
}

function hasSlashUuidPrefix(rest: string): boolean {
	if (rest.length < 37 || rest.charCodeAt(0) !== 47) return false;
	for (let i = 1; i < 37; i++) {
		if (i === 9 || i === 14 || i === 19 || i === 24) {
			if (rest.charCodeAt(i) !== 45) return false;
		} else {
			const c = rest.charCodeAt(i);
			if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
		}
	}
	return true;
}

const UUID_HEX = '0123456789abcdef';
const hexNibble = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c - 87);
let cachedFlipKey = '';
let cachedFlipState = 0;

/** the UUID of a blob: URL's path (`/<uuid>...`) flipped by `key`, the rest as it is */
function flipUUID(rest: string, key: string): string {
	if (!hasSlashUuidPrefix(rest)) return rest;
	// FNV-1a of the key, then a xorshift stream: a nibble a digit
	let state: number;
	if (key === cachedFlipKey) {
		state = cachedFlipState;
	} else {
		state = 0x811c9dc5;
		for (let i = 0; i < key.length; i++)
			state = Math.imul(state ^ key.charCodeAt(i), 0x01000193);
		cachedFlipKey = key;
		cachedFlipState = state;
	}
	let out = '/';
	for (let i = 1; i < 37; i++) {
		const c = rest.charCodeAt(i);
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		if (c === 45) {
			out += '-';
			continue;
		}
		// the version digit (4) stays, the variant keeps its two top bits
		const mask = i === 15 ? 0 : i === 20 ? 3 : 15;
		// never the digit itself everywhere: one flip at least
		const flip = (state >>> 4) & mask || (i === 1 ? 1 : 0);
		out += UUID_HEX[hexNibble(c) ^ flip];
	}
	return rest.length === 37 ? out : out + rest.slice(37);
}

const blobExtensionId = (url: string): string | null => {
	if (url.length < 57 || url.charCodeAt(5) !== 99 || url.charCodeAt(56) !== 47)
		return null;
	if (!url.startsWith('blob:chrome-extension://')) return null;
	for (let i = 24; i < 56; i++) {
		const c = url.charCodeAt(i);
		if (c < 97 || c > 112) return null;
	}
	return url.slice(24, 56);
};

/** a page-origin blob: URL as the proxy's; anything else as it is */
export function proxyBlobURL(url: string): string {
	if (!blobOrigins || !url.startsWith('blob:')) return url;
	// (an extension's page reads its own as Chrome's, chrome-extension://:
	// src/extensions/runtime/present.ts)
	const extension = blobExtensionId(url);
	if (extension && blobOrigins.page === `https://${extension}.invalid`)
		url = `${blobOrigins.pagePrefix}${url.slice(57)}`;
	if (!url.startsWith(blobOrigins.pagePrefix)) return url;
	const rest = url.slice(blobOrigins.pagePrefix.length - 1);
	return `blob:${blobOrigins.proxy}${blobOrigins.flip ? flipUUID(rest, blobOrigins.flip) : rest}`;
}

/** a proxy-origin blob: URL as the page's; anything else as it is */
export function pageBlobURL(url: string): string {
	if (!blobOrigins || !url.startsWith('blob:')) return url;
	if (!url.startsWith(blobOrigins.proxyPrefix)) return url;
	const rest = url.slice(blobOrigins.proxyPrefix.length - 1);
	return `blob:${blobOrigins.page}${blobOrigins.flip ? flipUUID(rest, blobOrigins.flip) : rest}`;
}

/** the browser's UUID of a blob: URL a page of `origin` names by `uuid` (the service worker: BLOB_ROUTE) */
export function proxyBlobUUID(
	uuid: string,
	origin: string,
	proxy: string,
	key: string,
): string {
	return origin === proxy ? flipUUID(`/${uuid}`, key).slice(1) : uuid;
}

/**
 * The proxy's origins besides the realm's own that a config names: with the
 * site pool (docs/site-pool.md) a slot's hub, the hub's controller when that
 * is a frame of another origin (isolation mode: SitesConfig.home) and every
 * slot (Config.sites), or a hub's slots (Config.slotOrigins). A route on one
 * is a route, and a route to one is the proxy's own origin. Never a reason
 * to treat one as the document's origin: the slots are other origins to the
 * emulated same-origin policy.
 */
export function proxyOrigins(config: Pick<Config, 'sites' | 'slotOrigins'>) {
	const sites = config.sites;
	return [
		...(sites
			? [
					sites.hub,
					...(sites.home && sites.home !== sites.hub ? [sites.home] : []),
					...(sites.origins ?? []),
				]
			: []),
		...(config.slotOrigins ?? []),
	];
}

export function isProxyOrigin(
	config: Pick<Config, 'sites' | 'slotOrigins'>,
	origin: string,
): boolean {
	const sites = config.sites;
	if (sites) {
		if (sites.hub === origin) return true;
		if (sites.home && sites.home === origin) return true;
		const origins = sites.origins;
		if (origins) {
			for (let i = 0; i < origins.length; i++) {
				if (origins[i] === origin) return true;
			}
		}
	}
	const slots = config.slotOrigins;
	if (slots) {
		for (let i = 0; i < slots.length; i++) {
			if (slots[i] === origin) return true;
		}
	}
	return false;
}

/**
 * Where routes live, as `<proxy origin><scope>`: the realm's own (the
 * client's) or every controller's (the service worker's). A URL under one
 * of them is already a route.
 */
const routeScopes = new Set<string>();
let routeScopesArr: string[] = [];

function syncRouteScopes() {
	routeScopesArr = [...routeScopes];
}

export function addRouteScope(origin: string, scope: string) {
	const key = `${origin}${scope}`;
	if (!routeScopes.has(key)) {
		routeScopes.add(key);
		syncRouteScopes();
	}
}

/** every route scope known here, as `<origin><scope>` (a rewrite worker is told the service worker's) */
export function routeScopeList(): string[] {
	return [...routeScopes];
}

/** take on route scopes as routeScopeList gave them */
export function addRouteScopes(scopes: string[]) {
	const before = routeScopes.size;
	for (const scope of scopes) routeScopes.add(scope);
	if (routeScopes.size !== before) syncRouteScopes();
}

/** the route scopes as routeScopeList gave them, and no others (the rewriter library, for each caller) */
export function setRouteScopes(scopes: string[]) {
	routeScopes.clear();
	for (const scope of scopes) routeScopes.add(scope);
	syncRouteScopes();
}

/**
 * The real URL a route of a known scope stands for, through any depth (a
 * route of a route of a URL is that URL), with the outermost hash; null when
 * `url` is not a route. Any controller id and any kind of the scope; decoded
 * with `codec`, so a foreign controller's route with another codec stays as
 * it is. An inline document's address names a token, not a URL.
 *
 * A codec without a key (plain, base64) decodes every controller's routes
 * alike, a STomp's the page runs among them (proxy-ception,
 * docs/proxyception.md), whose routes are of the proxy's origin too: given
 * `own`, the caller's address (`/stomp/<id>/`, or with its origin), such a
 * codec takes only routes of that id for its own, and leaves another id's
 * (and a link's route, which names none) to the STomp that made them.
 */
export function unwrapRoute(
	url: URL,
	codec: GenericCodec,
	own?: string,
): URL | null {
	let real: URL | null = null;
	let href = url.href;
	for (let depth = 0; depth < 8; depth++) {
		let scope: string | undefined;
		for (let i = 0; i < routeScopesArr.length; i++) {
			const candidate = routeScopesArr[i];
			if (href.startsWith(candidate)) scope = candidate;
		}
		if (!scope) break;
		const rest = href.slice(scope.length);
		// (a link's route names no controller: with such a codec it is the
		// inner STomp's as likely as this one's, and a link of this one's
		// reaches its worker by its own route, never as a route of a route)
		if (!codec.key && own !== undefined) {
			const ownId = addressId(own, scope);
			const id = leadingId(rest);
			if (
				ownId &&
				(rest.startsWith(`${LINK_SEGMENT}/`) || (id && id !== ownId))
			)
				break;
		}
		// a link's route (src/visited.ts): the context, a space, the URL
		if (rest.startsWith(`${LINK_SEGMENT}/`)) {
			const link = linkRouteURL(rest.slice(LINK_SEGMENT.length + 1), codec);
			if (!link) break;
			real = link;
			href = link.href;
			continue;
		}
		// `<id>/<kind>/<encoded>`, or `<kind>/<encoded>` where the scope is the
		// controller's directory (a config from before addresses)
		const id = leadingId(rest);
		const directories = id ? [`${scope}${id}/`, scope] : [scope];
		let next: URL | null = null;
		for (const directory of directories) {
			if (href.startsWith('inline:', directory.length)) break;
			try {
				const parsed = parseRoutedURL(href, codec, directory).url.url;
				if (isRouteProtocol(parsed.protocol)) {
					next = parsed;
					break;
				}
			} catch {
				// not a route of this directory
			}
		}
		if (!next) break;
		real = next;
		href = next.href;
	}
	return real;
}

const isSegmentChar = (c: number): boolean =>
	(c >= 97 && c <= 122) ||
	(c >= 65 && c <= 90) ||
	(c >= 48 && c <= 57) ||
	c === 95 ||
	c === 45;

function leadingId(rest: string): string | null {
	const slash = rest.indexOf('/');
	if (slash <= 0) return null;
	for (let i = 0; i < slash; i++) {
		if (!isSegmentChar(rest.charCodeAt(i))) return null;
	}
	return rest.slice(0, slash);
}

/** the controller id of the address `own` under `scope` (`<origin><scope>`), or null */
function addressId(own: string, scope: string): string | null {
	const scopeLen = scope.length;
	const ownLen = own.length;
	if (
		scopeLen > 0 &&
		scope.charCodeAt(scopeLen - 1) === 47 &&
		ownLen > scopeLen + 1 &&
		own.charCodeAt(ownLen - 1) === 47 &&
		own.startsWith(scope) &&
		!scope.includes('?') &&
		!scope.includes('#')
	) {
		const slash = ownLen - 1;
		let valid = true;
		for (let i = scopeLen; i < slash; i++) {
			if (!isSegmentChar(own.charCodeAt(i))) {
				valid = false;
				break;
			}
		}
		if (valid) return own.slice(scopeLen, slash);
	}
	let path: string;
	try {
		path = new URL(own, scope).pathname;
	} catch {
		return null;
	}
	const scopePath = fastPathnameOf(scope) ?? new URL(scope).pathname;
	if (!path.startsWith(scopePath)) return null;
	const slash = path.length - 1;
	if (slash <= scopePath.length || path.charCodeAt(slash) !== 47) return null;
	for (let i = scopePath.length; i < slash; i++) {
		if (!isSegmentChar(path.charCodeAt(i))) return null;
	}
	return path.slice(scopePath.length, slash);
}

/**
 * The real URL of a link route's part after `<scope>~/` (src/visited.ts,
 * which parses the context as well), with its fragment; null when it does
 * not decode to one
 */
export const linkRouteURL = (rest: string, codec: GenericCodec): URL | null =>
	decodeLinkRoute(rest, codec)?.url ?? null;

/**
 * In a page or a worker: the route of a blob: URL (the browser's form) a
 * load of `kind` takes when the page's bytes in it were never rewritten
 * (src/inject/modules/ObjectURL.ts), or null to load it as it is. `given`
 * is the URL as the page gave it.
 */
let blobRoute:
	((kind: string, href: string, given: string) => string | null) | null = null;
/**
 * One per bundle: the realm that runs it sets it, another realm the bundle
 * hooks (a javascript: or about:blank frame of the page's) only when none
 * is set, as its client goes with its frame
 */
export function setBlobRoute(route: typeof blobRoute, own: boolean) {
	if (own || !blobRoute) blobRoute = route;
}

export function routeURL(resourceType: string, url: StompURL) {
	if (!isRouteProtocol(url.url.protocol)) {
		// url is out of the scope of STomp (a page-origin blob: URL becomes
		// the proxy's, which is the one the browser knows)
		const given = url.toString();
		const href = proxyBlobURL(given);
		return (
			(href.startsWith('blob:') && blobRoute?.(resourceType, href, given)) ||
			href
		);
	}

	// a URL that is already a route (the page read its raw proxy URL through
	// a path the rewriter missed) is routed as the real URL it stands for:
	// routed again it would be the proxy's own route fetched as a site's
	const real = routeScopes.size
		? unwrapRoute(url.url, url.codec, url.directory)
		: null;
	if (real) url = StompURL.from(real, url);

	// what a renderer's memory cache keeps carries its document's site's
	// mark (src/memoryMark.ts)
	const mark = isMarkedKind(resourceType)
		? (url.mark ?? realmCacheMark())
		: '';
	return `${url.directory}${resourceType}${mark ? CACHE_MARK + mark : ''}/${url.encode(isDocumentKind(resourceType))}`;
}

/**
 * The name of the one entry a GET form's submission carries through the
 * proxy (the inject's FormQuery module): its value is the form's query,
 * sealed, so the route reads `?=<sealed>`
 */
export const FORM_QUERY_NAME = '';

const isFormQueryChar = (c: number): boolean =>
	isSegmentChar(c) || c === 36 || c === 58 || c === 126;

/**
 * The query a route's own query stands for (`?` and the text, as a URL's
 * `search`): a GET form's sealed query opened, anything else (a query the
 * browser wrote after the route as it was) as it is
 */
export function formQuery(codec: GenericCodec, search: string): string {
	const len = search.length;
	if (len < 2 || search.charCodeAt(0) !== 63 || search.charCodeAt(1) !== 61)
		return search;
	for (let i = 2; i < len; i++) {
		if (!isFormQueryChar(search.charCodeAt(i))) return search;
	}
	if (len === 2) return '?';
	try {
		const query = codec.decode(search.slice(2));
		return query ? `?${query}` : search;
	} catch (error) {
		return search;
	}
}

/** whether routes of `kind` are documents (src/rewriteHTML.ts routeHTML), whose fragment is sealed */
export function isDocumentKind(kind: string): boolean {
	return kind === 'html' || kind.startsWith('html:');
}

/**
 * Raw binary data
 */
export function routeBinary(resource: StompURL) {
	if (resource.url.protocol === 'data:') {
		return resource.toString();
	}

	return routeURL('binary', resource);
}

/**
 * A srcset or picture candidate: binary data too, under its own kind, since
 * Chrome blocks an insecure one where it upgrades an insecure `src`
 * (src/mixedContent.ts) and the worker sees the destination `image` for both
 */
export function routeImageSet(resource: StompURL) {
	if (resource.url.protocol === 'data:') {
		return resource.toString();
	}

	return routeURL('binary:set', resource);
}

/**
 * navigator.postBeacon request
 */
export function routeXHR(resource: StompURL) {
	if (resource.url.protocol === 'data:') {
		return resource.toString();
	}

	return routeURL('xhr', resource);
}

/**
 * The route of a request a page's policy refused (src/server/rewrites.ts),
 * and of an EventSource's, which a network error would have reconnect
 */
export const REFUSED_ROUTE = 'refused';
export const REFUSED_SOURCE_ROUTE = 'refusedsource';

/**
 * Where a worker's request its policy refuses goes instead (a fetch, an
 * XMLHttpRequest, an EventSource, an import, a worker): the service worker
 * answers it with a network error, so the browser fails it as it fails a
 * refused one, with its own error, and an error that names the route
 * names `resource` (a local scheme's names no URL)
 */
export function routeRefused(resource: StompURL, eventSource = false) {
	return routeURL(
		eventSource ? REFUSED_SOURCE_ROUTE : REFUSED_ROUTE,
		isRouteProtocol(resource.url.protocol)
			? resource
			: StompURL.from(new URL('http://refused.invalid/'), resource),
	);
}

/**
 * Where the bundles live for a routed URL: its directory is the controller's
 * address (`/stomp/<id>/`, with or without the origin in front), the assets
 * are served from the scope (`/stomp/`), so the address is swapped for the
 * scope and whatever preceded it is kept. Without a scope (an old config)
 * the directory is the scope.
 */
export function assetBase(url: StompURL, config?: Config): string {
	const { directory } = url;
	const base =
		!config?.scope || !config.directory || !directory.endsWith(config.directory)
			? directory
			: `${directory.slice(0, -config.directory.length)}${config.scope}`;
	if (base.startsWith('null/') && ownBundle?.origin)
		return `${ownBundle.origin}${base.slice(4)}`;
	if (
		base.startsWith('/') &&
		ownBundle?.origin &&
		typeof location === 'object' &&
		location.origin === 'null'
	)
		return `${ownBundle.origin}${base}`;
	return base;
}

/**
 * Only the aes, base64 and siv codecs read crypto-js, so only they load the
 * full inject bundle, which carries it (build.js, src/cryptoStub.ts); the
 * xor and generic codecs load the crypto-free injectDocument/injectWorker. A
 * call with no config takes the crypto-free bundle: the controller defaults
 * to the xor codec, and a document a shell makes always carries its config.
 */
function cryptoInject(config?: Config): boolean {
	return (
		config?.codec === 'aes' ||
		config?.codec === 'base64' ||
		config?.codec === 'siv'
	);
}

/** the document bundle this realm was loaded from: its origin, file name and query (ownDocumentBundle) */
let ownBundle: { origin: string; name: string; query: string } | null = null;

/**
 * Note the URL a document bundle was loaded from (src/inject/dom/entry.ts):
 * a shell this realm makes (a srcdoc frame's, a document it writes) names
 * the same file of the same build, as the service worker's shell named it,
 * whichever service worker is now in charge
 */
export function ownDocumentBundle(src: string) {
	try {
		const parsed = new URL(src);
		ownBundle = {
			origin: parsed.origin !== 'null' ? parsed.origin : '',
			name: parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1),
			query: parsed.search,
		};
	} catch (error) {
		// no URL: the build's own name, below
	}
}

/**
 * The origin of the document bundle this realm was loaded from, or `''` if
 * unknown (opaque / non-document realm).
 */
export function ownDocumentOrigin(): string {
	return ownBundle?.origin ?? '';
}

const DOCUMENT_QUERY = DOCUMENT ? `?${encodeURIComponent(DOCUMENT)}` : '';
const DOCUMENT_FULL_QUERY = DOCUMENT_FULL
	? `?${encodeURIComponent(DOCUMENT_FULL)}`
	: '';
const WORKER_QUERY = WORKER ? `?${encodeURIComponent(WORKER)}` : '';
const WORKER_FULL_QUERY = WORKER_FULL
	? `?${encodeURIComponent(WORKER_FULL)}`
	: '';
const CORE_QUERY = `?${encodeURIComponent(CORE)}`;
const LIBRARY_QUERY = `?${encodeURIComponent(LIBRARY)}`;
const BUILD_QUERY = `?${encodeURIComponent(BUILD)}`;

/**
 * The document bundle's file for `config`, as a shell names it
 * (injectDocumentJS): its name and its hash (version.ts DOCUMENT), which a
 * host may let browsers keep for good and the service worker keeps
 * (serviceWorker.ts documentBundle), so no document waits for a
 * revalidation of it before its first script
 */
export function injectDocumentFile(config?: Config) {
	const full = cryptoInject(config);
	const name = assetName(
		config?.assets,
		full ? 'injectDocumentFull' : 'injectDocument',
	);
	if (ownBundle?.name === name) return `${name}${ownBundle.query}`;
	const query = full ? DOCUMENT_FULL_QUERY : DOCUMENT_QUERY;
	return query ? `${name}${query}` : name;
}

/**
 * The attribute of a shell's document bundle script that names the
 * client the bundle makes. In a window that already holds that client (a
 * frame its parent injected before it navigated, whose Window the browser
 * kept) the bundle evaluates nothing: its first statement reads this
 * (build.js DOCUMENT_GUARD), and what it would make the shell throws away.
 * In the script's attributes, not its URL, so the file stays one cache
 * entry and one compiled script for every controller.
 */
export const BUNDLE_CLIENT = 'data-c';

export function injectDocumentJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${injectDocumentFile(config)}`;
}

/** the extensions' runtime (docs/extensions.md), by its served name, as the inject bundle is asked for */
export function extensionsRuntimeJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${assetName(config?.assets, 'extensionsRuntime')}`;
}

export function injectWorkerFile(config?: Config) {
	const full = cryptoInject(config);
	const name = assetName(
		config?.assets,
		full ? 'injectWorkerFull' : 'injectWorker',
	);
	const query = full ? WORKER_FULL_QUERY : WORKER_QUERY;
	return query ? `${name}${query}` : name;
}

export function injectWorkerJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${injectWorkerFile(config)}`;
}

/**
 * The light rewriter library asset (a top's shell loads it,
 * src/rewriteHTML.ts; a worker or sandboxed frame fetches it,
 * src/inject/rewriter.ts), by the URL the controller fetched it with when it
 * started: the same cache entry
 */
export function rewriterLibJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${libraryFile(config?.assets)}`;
}

/**
 * The rewriter's wasm core module, by the URL the controller fetched it with
 * (src/controller/index.ts), so a page's synchronous fetch of it on a cold
 * rewrite (src/inject/rewriter.ts) is answered from the HTTP cache
 */
export function coreWasm(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${coreFile(config?.assets)}`;
}

/**
 * The core module's file as it is asked for: its name and its hash
 * (version.ts CORE), so that a host may let browsers keep it for good and
 * a top's synchronous fetch of it is answered by the HTTP cache without a
 * revalidation round trip to the host
 */
export function coreFile(assets?: Assets) {
	return `${assetName(assets, 'core')}${CORE_QUERY}`;
}

/** the rewriter library's file as it is asked for: its name and its build's hash */
export function libraryFile(assets?: Assets) {
	return `${assetName(assets, 'rewriterLib')}${LIBRARY_QUERY}`;
}

/**
 * the WebRTC worker's script (with its profile, whose channel it opens:
 * src/profile.ts), and the stack's wasm module it loads
 * (docs/webrtc-over-wisp.md)
 */
export function rtcWorkerJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${assetName(config?.assets, 'rtcWorker')}${config?.profile ? `?profile=${config.profile}` : ''}`;
}
export function rtcModule(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${assetName(config?.assets, 'rtc')}`;
}
/** the WebRTC stand-in library (src/inject/dom/rtcStack.ts), asked for by this build */
export function rtcStackJS(url: StompURL, config?: Config) {
	return `${assetBase(url, config)}${assetName(config?.assets, 'rtcStack')}${BUILD_QUERY}`;
}

export function geckoXHR(url: StompURL) {
	return `${url.directory}gxhr`;
}

export function queueXHR(url: StompURL) {
	return `${url.directory}xhr`;
}

/*
// url will not be unrouted
// always store original url
 export function unrouteBinary(url) {
	if (url.url.protocol === 'data:') {
		return url.toString();
	}

	return parseRoutedURL()
}*/

export interface ParsedRoutedURL {
	/** the route's kind, without its integrity and cache marks */
	resource: string;
	url: StompURL;
	/** the integrity the load carries (src/sri.ts), '' for none */
	integrity: string;
	/** the cache mark of the document that routed it (src/memoryMark.ts), '' for none */
	cacheMark: string;
}

export function parseRoutedURL(
	routed: string,
	codec: GenericCodec,
	directory: string,
): ParsedRoutedURL {
	if (!routed.startsWith(directory)) {
		throw new Error('Outside directory');
	}

	const hashIndex = routed.indexOf('#');

	const path =
		hashIndex === -1
			? routed.slice(directory.length)
			: routed.slice(directory.length, hashIndex);

	const split = path.indexOf('/');

	if (split === -1) {
		throw new Error('Invalid route');
	}

	const rawKind = path.slice(0, split);
	let resource = rawKind;
	let integrity = '';
	let cacheMark = '';
	if (rawKind.indexOf(';') !== -1) {
		const [marked, sri] = splitIntegrityMark(rawKind);
		integrity = sri;
		[resource, cacheMark] = splitCacheMark(marked);
	}
	// every codec escapes `?`, so a literal one starts a query the browser put
	// after the route: a GET form submitted to a document's own address (a
	// form without an action) replaces that URL's query with its fields
	const query = path.indexOf('?', split + 1);
	const encoded =
		query === -1 ? path.slice(split + 1) : path.slice(split + 1, query);
	const decoded = codec.decode(encoded);
	let url = new URL(decoded);
	// as written: a query of `?` alone is an empty one (src/urlShape.ts); a
	// GET form's sealed query opened (formQuery)
	if (query !== -1) url = withQuery(url, formQuery(codec, path.slice(query)));

	if (hashIndex !== -1) {
		const fragment = routed.slice(hashIndex + 1);
		url.hash = `#${isDocumentKind(resource) ? openFragment(codec, fragment) : fragment}`;
	} else if (decoded.indexOf('#') !== -1) {
		url.hash = '';
	}

	return {
		resource,
		url: StompURL.of(url, codec, directory),
		integrity,
		cacheMark,
	};
}

export declare interface DataURI {
	attributes: string[];
	mime: string;
	data: string;
}

let sharedDataEncoder: TextEncoder | null = null;
let sharedDataDecoder: TextDecoder | null = null;

function bytesToBase64(bytes: Uint8Array): string {
	return encodeBase64(bytes);
}

function isBase64DataUri(attributes: string[]): boolean {
	const len = attributes.length;
	if (len === 0) return false;
	const last = attributes[len - 1];
	if (last.length !== 6) return false;
	if (last === 'base64') return true;
	return (
		(last.charCodeAt(0) === 98 || last.charCodeAt(0) === 66) &&
		(last.charCodeAt(1) === 97 || last.charCodeAt(1) === 65) &&
		(last.charCodeAt(2) === 115 || last.charCodeAt(2) === 83) &&
		(last.charCodeAt(3) === 101 || last.charCodeAt(3) === 69) &&
		last.charCodeAt(4) === 54 &&
		last.charCodeAt(5) === 52
	);
}

export function parseDataURI(pathname: string): DataURI {
	const comma = pathname.indexOf(',');
	const type = comma === -1 ? pathname : pathname.slice(0, comma);
	const semi = type.indexOf(';');
	const mime = semi === -1 ? type : type.slice(0, semi);
	const attributes: string[] = [];
	if (semi !== -1) {
		let pos = semi + 1;
		const len = type.length;
		while (pos <= len) {
			const next = type.indexOf(';', pos);
			const end = next === -1 ? len : next;
			attributes.push(type.slice(pos, end));
			if (next === -1) break;
			pos = next + 1;
		}
	}
	if (comma === -1) {
		return {
			mime,
			attributes,
			data: '',
		};
	}
	let data = pathname.slice(comma + 1);

	if (isBase64DataUri(attributes)) {
		// the bytes are text (a script, a document, a stylesheet) in UTF-8;
		// atob alone gives one character per byte and mangles anything beyond
		// Latin-1
		try {
			const bytes = decodeBase64Strict(data);
			if (bytes !== null) {
				if (!sharedDataDecoder) sharedDataDecoder = new TextDecoder();
				data = sharedDataDecoder.decode(bytes);
			}
		} catch {
			// not valid base64, keep the raw body
		}
	} else if (data.includes('%')) {
		// RFC 2397 bodies are percent-encoded (Reddit ships scripts as
		// data:text/javascript,%7B...); the parser needs the real text
		try {
			data = decodeURIComponent(data);
		} catch {
			// not valid percent-encoding, keep the raw body
		}
	}

	return {
		mime,
		attributes,
		data,
	};
}

export function createDataURI(data: DataURI) {
	const attrs = data.attributes;
	let header = data.mime;
	if (attrs.length) {
		header += `;${attrs[0]}`;
		for (let i = 1; i < attrs.length; i++) header += `;${attrs[i]}`;
	}
	if (isBase64DataUri(data.attributes)) {
		const raw = data.data;
		const len = raw.length;
		if (len === 0) return `data:${header},`;
		if (len <= 128) {
			const out = new Uint8Array(len);
			let ascii = true;
			for (let i = 0; i < len; i++) {
				const c = raw.charCodeAt(i);
				if (c >= 0x80) {
					ascii = false;
					break;
				}
				out[i] = c;
			}
			if (ascii) return `data:${header},${bytesToBase64(out)}`;
		}
		if (!sharedDataEncoder) sharedDataEncoder = new TextEncoder();
		return `data:${header},${bytesToBase64(sharedDataEncoder.encode(raw))}`;
	}
	return `data:${header},${encodeURIComponent(data.data)}`;
}
