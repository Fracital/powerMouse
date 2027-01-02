// Content scripts from the worker (docs/extensions.md "Content scripts"):
// the worker serves the document, so it matches the extensions' entries on
// the document's real URL and writes what runs into the document's shell,
// ahead of the inject bundle: the runtime asset, the payload, and one
// `<script src>` per entry whose route answers the entry's files rewritten
// once and wrapped as a function the runtime calls at its run_at point.
// A document no extension reaches gets none of it, but for a page of the
// Chrome Web Store, whose API the runtime defines (webstore.ts).
import { scriptMatches } from '../../extensions/match';
import {
	cleanPath,
	extensionOfURL,
	extensionURL,
} from '../../extensions/origin';
import {
	BACKGROUND_PAGE,
	CONTENT_SCRIPT_ROUTE,
	RUNTIME_GLOBAL,
	serviceWorkerPage,
	type ContextKind,
	type RuntimePayload,
	type ShippedEntry,
	type ShippedExtension,
} from '../../extensions/types';
import { EXTENSION_CHANGES } from '../../transport/messages';
import { fastCanonicalOrigin, fastPathnameOf } from '../../urlShape';
import type { ExtensionRegistry, Loaded, ScriptEntry } from './registry';
import { extensionState, scriptCache } from './store';
import { isStoreURL } from './webstore';
import { worldModule, worldScript } from './worldSource';

declare const self: ServiceWorkerGlobalScope;

const ORIGIN_KEY_CACHE_MAX = 256;
const originKeyCache = new Map<string, string>();
function encodeOriginCached(origin: string): string {
	const hit = originKeyCache.get(origin);
	if (hit !== undefined) return hit;
	const encoded = encodeURIComponent(origin);
	if (originKeyCache.size >= ORIGIN_KEY_CACHE_MAX) {
		const oldest = originKeyCache.keys().next().value;
		if (oldest !== undefined) originKeyCache.delete(oldest);
	}
	originKeyCache.set(origin, encoded);
	return encoded;
}

/** what the shell of a document is told */
export interface ExtensionShell {
	/** the markup that goes before the inject bundle's script */
	head(loading: string, attribute: string): string;
	/** what the markup is made of (a slot's worker is handed it: ../remoteExtensions.ts) */
	parts: ShellParts;
}

/** a document's shell part as data: the runtime's URL, its payload and the entries' routes */
export interface ShellParts {
	runtime: string;
	/** the payload, as the script's text writes it */
	json: string;
	routes: string[];
}

/** the shell part of `parts` */
export const shellOf = (parts: ShellParts): ExtensionShell => ({
	parts,
	head: (loading, attribute) => {
		let out = `<script${loading} src="${parts.runtime}"></script><script${attribute}>self.${RUNTIME_GLOBAL}?.prepare(${parts.json});</script>`;
		for (let i = 0; i < parts.routes.length; i++) {
			out += `<script${loading} src="${parts.routes[i]}"></script>`;
		}
		return out;
	},
});

/** what the worker knows of a document it is about to serve */
export interface ShellDocument {
	/** the real URL */
	url: string;
	/** its service worker client */
	client: string;
	/** The browser-assigned resulting client of a navigation, never a fetch. */
	navigationClient?: string;
	/** the outermost proxied document of its frame */
	top: boolean;
	/** the controller's address */
	directory: string;
	/** a text document served as the HTML Chrome renders it in: the type it came as */
	contentType?: string;
}

export interface ShellDeps {
	/** the runtime asset's URL */
	runtime: string;
	/** a stylesheet of an extension's, rewritten for the proxy (its URL is the file's) */
	rewriteCSS(css: string, url: string): string;
	/** the inject's access API's name (src/helperNames.ts) */
	access: string;
}

// ---- the documents' tokens -------------------------------------------------

const UTF8_ENCODER = new TextEncoder();
const HEX: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

let secret: Promise<CryptoKey> | null = null;

function key(): Promise<CryptoKey> {
	if (secret) return secret;
	const pending: Promise<CryptoKey> = (async () => {
		let raw = (await extensionState.get('_', 'secret')) as
			Uint8Array | undefined;
		if (!(raw instanceof Uint8Array) || raw.length !== 32) {
			raw = crypto.getRandomValues(new Uint8Array(32));
			await extensionState.put('_', 'secret', raw);
		}
		return crypto.subtle.importKey(
			'raw',
			raw as Uint8Array<ArrayBuffer>,
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign'],
		);
	})().catch((error) => {
		if (secret === pending) secret = null;
		throw error;
	});
	secret = pending;
	return pending;
}

/**
 * What a content document shows the worker on its calls for an extension:
 * that this worker shipped the extension's scripts to that client. A
 * document of another site never has one (it is written into the shell of a
 * matching document only)
 */
function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len > 128) return UTF8_ENCODER.encode(text);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = text.charCodeAt(i);
		if (c > 127) return UTF8_ENCODER.encode(text);
		out[i] = c;
	}
	return out;
}

export async function documentToken(id: string, client: string) {
	const signed = await crypto.subtle.sign(
		'HMAC',
		await key(),
		encodeAsciiOrUtf8(`${id}|${client}`) as BufferSource,
	);
	const bytes = new Uint8Array(signed);
	let out = '';
	for (let i = 0; i < 18; i++) out += HEX[bytes[i]];
	return out;
}

// ---- matching --------------------------------------------------------------

function entryMatches(entry: ScriptEntry, url: string, top: boolean) {
	if (!entry.allFrames && !top) return false;
	return scriptMatches(
		{
			matches: entry.matches,
			exclude_matches: entry.excludeMatches,
			include_globs: entry.includeGlobs,
			exclude_globs: entry.excludeGlobs,
		},
		url,
	);
}

/** the route of an entry's function */
export function entryRoute(
	directory: string,
	loaded: Loaded,
	entry: ScriptEntry,
): string {
	return `${directory}${CONTENT_SCRIPT_ROUTE}/${loaded.record.id}/${loaded.record.generation}/${entry.key}.js`;
}

/** an extension page's kind, by its path (the hub names a popup's or offscreen document's frame) */
function pageKind(loaded: Loaded, path: string): ContextKind {
	const background = loaded.record.manifest.background;
	if (
		path === BACKGROUND_PAGE ||
		(background?.service_worker &&
			path === serviceWorkerPage(background.service_worker)) ||
		(background?.page && path === cleanPath(background.page))
	)
		return 'background';
	return 'tab';
}

const stripLeadingSlashes = (value: string): string => {
	let i = 0;
	while (i < value.length && value.charCodeAt(i) === 47) i++;
	return i === 0 ? value : value.slice(i);
};
function escapeScript(json: string): string {
	let out = '';
	let from = 0;
	for (let i = 0; i < json.length; i++) {
		const code = json.charCodeAt(i);
		let esc: string;
		if (code === 60) esc = "\\u003c";
		else if (code === 0x2028) esc = "\\u2028";
		else if (code === 0x2029) esc = "\\u2029";
		else continue;
		out += json.slice(from, i) + esc;
		from = i + 1;
	}
	return from === 0 ? json : out + json.slice(from);
}

/**
 * The shell's part for a document: null when no extension reaches it, so
 * such a document is served exactly as without extensions
 */
export async function documentShell(
	registry: ExtensionRegistry,
	doc: ShellDocument,
	deps: ShellDeps,
): Promise<ExtensionShell | null> {
	// the Web Store's pages have its API with no extension installed (webstore.ts)
	const store = isStoreURL(doc.url);
	if (!registry.any && !store) return null;
	await registry.ready();
	const payload: RuntimePayload = {
		channel: doc.directory,
		client: doc.client,
		url: doc.url,
		top: doc.top,
		tokens: {},
		access: deps.access,
	};
	if (doc.contentType) payload.contentType = doc.contentType;
	if (store && doc.navigationClient) {
		payload.store = {
			token: await documentToken(
				`store:${doc.directory}`,
				doc.navigationClient,
			),
			changes: `${EXTENSION_CHANGES}${fastPathnameOf(self.registration.scope) ?? new URL(self.registration.scope).pathname}`,
		};
	}
	const routes: string[] = [];
	const own = extensionOfURL(doc.url);
	if (own) {
		const loaded = registry.get(own);
		if (!loaded?.record.enabled) return null;
		const path = stripLeadingSlashes(
			fastPathnameOf(doc.url) ?? new URL(doc.url).pathname,
		);
		payload.page = {
			...registry.shipped(loaded),
			kind: pageKind(loaded, path),
		};
		const background = loaded.record.manifest.background;
		if (
			background?.service_worker &&
			path === serviceWorkerPage(background.service_worker)
		)
			payload.serviceWorker = {
				url: extensionURL(own, cleanPath(background.service_worker)),
				module: background.type === 'module',
			};
	} else {
		const fastOrigin =
			doc.url.length > 0 && doc.url.charCodeAt(0) === 104
				? fastCanonicalOrigin(doc.url)
				: null;
		if (fastOrigin === null) {
			if (!doc.url || doc.url.indexOf(':') === -1) return null;
			let proto: string;
			try {
				proto = new URL(doc.url).protocol;
			} catch {
				return null;
			}
			if (proto !== 'http:' && proto !== 'https:') return null;
		}
		const content: ShippedExtension[] = [];
		// no extension scripts the store's pages, as in Chrome ("The
		// extensions gallery cannot be scripted"): none could press its
		// buttons for the user
		for (const loaded of store ? [] : registry.enabled()) {
			const entries: ShippedEntry[] = [];
			for (const entry of registry.entriesOf(loaded)) {
				if (!entryMatches(entry, doc.url, doc.top)) continue;
				const css = await stylesheets(registry, loaded, entry, doc, deps);
				const js = entry.js.length > 0;
				if (!js && !css) continue;
				const shipped: ShippedEntry = {
					key: entry.key,
					runAt: entry.runAt,
					world: entry.world,
					js,
					css,
				};
				if (entry.local && entry.allFrames) shipped.local = entry.local;
				entries.push(shipped);
				if (js) routes.push(entryRoute(doc.directory, loaded, entry));
			}
			// an extension that may inject into the document (scripting,
			// tabs.executeScript) has its runtime there with no entry
			if (!entries.length && !registry.reaches(loaded, doc.url)) continue;
			// a site its site access withholds: the entries wait for a click
			const blocked =
				entries.length > 0 &&
				!registry.siteGranted(
					loaded,
					doc.url,
					registry.tabOfClient(doc.client ?? undefined),
				);
			const shippedExt: ShippedExtension = {
				...registry.shipped(loaded),
				entries,
			};
			if (blocked) shippedExt.blocked = true;
			content.push(shippedExt);
			if (doc.client)
				payload.tokens[loaded.record.id] = await documentToken(
					loaded.record.id,
					doc.client,
				);
		}
		if (content.length) payload.content = content;
		else if (!store) return null;
	}
	return shellOf({
		runtime: deps.runtime,
		json: escapeScript(JSON.stringify(payload)),
		routes,
	});
}

/** an entry's stylesheets, rewritten for the document's address, kept per worker start */
const cssKept = new Map<string, string>();

async function stylesheets(
	registry: ExtensionRegistry,
	loaded: Loaded,
	entry: ScriptEntry,
	doc: ShellDocument,
	deps: ShellDeps,
): Promise<string> {
	if (!entry.css.length) return '';
	const cacheKey = `${doc.directory}|${loaded.record.id}|${loaded.record.generation}|${entry.key}`;
	let css = cssKept.get(cacheKey);
	if (css === undefined) {
		const sources = await Promise.all(
			entry.css.map((path) => registry.source(loaded, path)),
		);
		const parts = entry.css.map((path, index) =>
			deps.rewriteCSS(
				registry.localizeCSS(loaded, sources[index]),
				extensionURL(loaded.record.id, path),
			),
		);
		css = parts.length ? parts[0] : '';
		for (let i = 1; i < parts.length; i++) css += `\n${parts[i]}`;
		if (!cssKept.has(cacheKey) && cssKept.size >= 256) {
			let removed = 0;
			for (const oldest of cssKept.keys()) {
				cssKept.delete(oldest);
				if (++removed >= 32) break;
			}
		}
		cssKept.set(cacheKey, css);
	}
	return css;
}

// ---- the entries' functions ------------------------------------------------

const ISOLATED_CHROME_RE =
	/(^|[^\w$.])(?:window|self|globalThis)\s*\??\.\s*chrome(?![\w$])/g;

/**
 * An isolated world's source with its window's `chrome` read as the
 * world's own: `window.chrome`, `self.chrome`, `globalThis.chrome` (and
 * with `?.`) become the function's `chrome`, as an isolated world's window
 * has the extension's (LanguageTool reads `self.chrome.runtime`, Grammarly
 * `window.chrome.runtime.getURL`). What reads it another way while the
 * script runs gets it from the runtime (entry.ts inWorld).
 */
export const isolatedSource = (source: string) =>
	source.includes('chrome') &&
	(source.includes('window') ||
		source.includes('self') ||
		source.includes('globalThis'))
		? source.replace(ISOLATED_CHROME_RE, '$1chrome')
		: source;

/**
 * A route's script: a call of the runtime's `define` with the code as a
 * function of its world's `chrome` (none in the MAIN world), and of the
 * callback an injection's result goes to (`result`). An injection's
 * function is handed the realm's own indirect eval after it, which runs a
 * file's code as global code and answers its completion value (fileBody)
 */
function quoteJsonString(s: string): string {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff))
			return JSON.stringify(s);
	}
	return `"${s}"`;
}

export function definition(
	id: string,
	key: string,
	world: string,
	body: string,
	result: boolean,
): string {
	const parameters =
		world === 'MAIN'
			? result
				? '$result,$eval'
				: ''
			: result
				? 'chrome,browser,$result,$eval'
				: 'chrome,browser';
	return `self.${RUNTIME_GLOBAL}?.define(${quoteJsonString(id)},${quoteJsonString(key)},function(${parameters}){\n${body}\n});`;
}

/**
 * An ISOLATED script's route: a call of the runtime's `define` with the
 * source its world runs (./worldSource.ts worldScript) and the URL it is
 * code at. Not rewritten: the world reaches the page only through its
 * membrane, whose every member is the page's hooked one
 * (src/extensions/runtime/world/)
 */
export const worldDefinition = (
	id: string,
	key: string,
	source: string,
	url: string,
): string =>
	`self.${RUNTIME_GLOBAL}?.define(${quoteJsonString(id)},${quoteJsonString(key)},${JSON.stringify(worldScript(source))},${quoteJsonString(url)});`;

/**
 * The query of an ISOLATED script's route that asks for it as a function
 * of `chrome` run in the page's realm, as before isolated worlds: for a
 * document that can make no world (one whose sandbox lets no script run,
 * where the inject's policy refuses eval: src/inject/dom/sandbox.ts)
 */
export const SHARED = 'shared';

/**
 * An injected file's body (MAIN and USER_SCRIPT worlds): its code, already
 * rewritten, run by the realm's eval as global code, as Chrome runs a file
 * (its declarations are the page's globals), and its completion value is
 * the injection's result (an isolated world's evaluates its code itself)
 */
export const fileBody = (rewritten: string) =>
	`$result($eval(${JSON.stringify(rewritten)}));`;

/** an injection's code as prepareExecution kept it, for its shared form */
export const injectionSource = (route: string) => `${route}?source`;

const parseInjectionRoute = (route: string): [string, string] | null => {
	if (!route.endsWith('.js')) return null;
	const xAt = route.lastIndexOf('/x/x');
	if (xAt < 33) return null;
	const idStart = xAt - 32;
	if (route.charCodeAt(idStart - 1) !== 47) return null;
	for (let i = idStart; i < xAt; i++) {
		const c = route.charCodeAt(i);
		if (c < 97 || c > 112) return null;
	}
	const keyStart = xAt + 3;
	const keyEnd = route.length - 3;
	if (keyEnd <= keyStart + 1) return null;
	for (let i = keyStart + 1; i < keyEnd; i++) {
		const c = route.charCodeAt(i);
		if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) continue;
		return null;
	}
	return [route.slice(idStart, xAt), route.slice(keyStart, keyEnd)];
};
const ownerOfRoute = (path: string): string | null => {
	if (path.charCodeAt(0) !== 47) return null;
	const slash = path.indexOf('/', 1);
	if (slash <= 1 || path.charCodeAt(slash + 33) !== 47) return null;
	const start = slash + 1;
	for (let i = start; i < start + 32; i++) {
		const c = path.charCodeAt(i);
		if (c < 97 || c > 112) return null;
	}
	return path.slice(start, start + 32);
};
const isInjectionPrefix = (path: string): boolean => {
	if (path.charCodeAt(0) !== 47) return false;
	const slash = path.indexOf('/', 1);
	if (slash <= 1 || path.length < slash + 36) return false;
	if (
		path.charCodeAt(slash + 33) !== 47 ||
		path.charCodeAt(slash + 34) !== 120 ||
		path.charCodeAt(slash + 35) !== 47
	)
		return false;
	for (let i = slash + 1; i <= slash + 32; i++) {
		const c = path.charCodeAt(i);
		if (c < 97 || c > 112) return false;
	}
	return true;
};
const parseEntryRoute = (path: string): [string, string, string] | null => {
	const len = path.length;
	if (len < 42 || path.charCodeAt(0) !== 47 || !path.endsWith('.js'))
		return null;
	const s1 = path.indexOf('/', 1);
	if (s1 <= 1) return null;
	const idStart = s1 + 1;
	const idEnd = idStart + 32;
	if (idEnd >= len || path.charCodeAt(idEnd) !== 47) return null;
	for (let i = idStart; i < idEnd; i++) {
		const c = path.charCodeAt(i);
		if (c < 97 || c > 112) return null;
	}
	const genStart = idEnd + 1;
	const genEnd = path.indexOf('/', genStart);
	if (genEnd <= genStart) return null;
	for (let i = genStart; i < genEnd; i++) {
		const c = path.charCodeAt(i);
		if (c < 48 || c > 57) return null;
	}
	const keyStart = genEnd + 1;
	const keyEnd = len - 3;
	if (keyEnd <= keyStart) return null;
	const k0 = path.charCodeAt(keyStart);
	if (k0 !== 109 && k0 !== 114 && k0 !== 117) return null;
	for (let i = keyStart + 1; i < keyEnd; i++) {
		const c = path.charCodeAt(i);
		if ((c >= 48 && c <= 57) || (c >= 97 && c <= 102)) continue;
		return null;
	}
	return [
		path.slice(idStart, idEnd),
		path.slice(genStart, genEnd),
		path.slice(keyStart, keyEnd),
	];
};

const NOT_FOUND_INIT: ResponseInit = { status: 404 };
const NO_SCRIPT_INIT: ResponseInit = {
	status: 404,
	headers: { 'content-type': 'text/javascript' },
};
const JS_UTF8_INIT: ResponseInit = {
	headers: { 'content-type': 'text/javascript; charset=utf-8' },
};
const IMMUTABLE_JS_INIT: ResponseInit = {
	headers: {
		'content-type': 'text/javascript; charset=utf-8',
		// the route names the generation: what it answers never changes
		'cache-control': 'max-age=31536000, immutable',
	},
};

/** answer an ISOLATED injection's route `?shared`: its kept code, rewritten and wrapped as a function */
async function sharedInjection(
	cache: Cache,
	request: Request,
	rewriteJS: (source: string, url: string) => string,
): Promise<Response> {
	const queryAt = request.url.indexOf('?');
	const route = queryAt === -1 ? request.url : request.url.slice(0, queryAt);
	const source = await cache.match(injectionSource(route));
	const parts = parseInjectionRoute(route);
	if (!source || !parts) return new Response(null, NOT_FOUND_INIT);
	const { code, url } = (await source.json()) as { code: string; url: string };
	const response = new Response(
		definition(
			parts[0],
			parts[1],
			'ISOLATED',
			rewriteJS(isolatedSource(code), url),
			true,
		),
		JS_UTF8_INIT,
	);
	try {
		await cache.put(request.url, response.clone());
	} catch {
		// Cache full or unavailable: still serve the response.
	}
	return response;
}

/** a world's module route (src/extensions/runtime/world/modules.ts), `<directory>extcs/<id>/<generation>/m/<path>` */
const MODULE_ROUTE = /^\/[^/]+\/([a-p]{32})\/(\d+)\/m\/(.+)$/;

/**
 * The real origin of the document a request came from, as the worker knows
 * its client; null when it cannot name one (no client, or one at no routed
 * URL), which is no origin to expose a file to
 */
export type ClientOrigin = () => Promise<string | null>;

/**
 * Answer a module an isolated world imports: the extension's file as the
 * world's loader links it, if the extension exposed it to the requesting
 * document's origin (web_accessible_resources), as Chrome loads a content
 * script's module. The origin is the request's client's, never one the
 * request names, so a page reads no file it could not fetch
 */
async function worldModuleResponse(
	registry: ExtensionRegistry,
	request: Request,
	parts: RegExpExecArray,
	origin: string | null,
): Promise<Response> {
	const [, id, generation, file] = parts;
	if (!origin) return new Response(null, NOT_FOUND_INIT);
	// kept per origin: what one origin was answered is no other's
	const reqOrigin = fastCanonicalOrigin(request.url);
	const reqPath = fastPathnameOf(request.url);
	let originAndPath: string;
	if (reqOrigin !== null && reqPath !== null) {
		originAndPath = reqOrigin + reqPath;
	} else {
		const at = new URL(request.url);
		originAndPath = `${at.origin}${at.pathname}`;
	}
	const key = `${originAndPath}?o=${encodeOriginCached(origin)}`;
	const cache = await caches.open(scriptCache(id));
	const kept = await cache.match(key);
	if (kept) return kept;
	await registry.ready();
	const loaded = registry.get(id);
	let path = '';
	try {
		path = stripLeadingSlashes(
			file.includes('%') ? decodeURIComponent(file) : file,
		);
	} catch (error) {
		// a malformed path is no file of the extension's
	}
	if (
		!loaded ||
		!path ||
		!loaded.record.files.includes(path) ||
		!registry.accessible(loaded, path, origin)
	)
		return new Response(null, NOT_FOUND_INIT);
	const url = extensionURL(id, path);
	let body: string;
	try {
		body = worldModule(await registry.source(loaded, path), url);
	} catch (error) {
		body = `({ i: [], b: [], r: [], f: function () { return async function* () { throw new SyntaxError(${JSON.stringify(`STomp could not read the module ${url}`)}); }; } })`;
	}
	const response = new Response(body, IMMUTABLE_JS_INIT);
	if (String(loaded.record.generation) === generation) {
		try {
			await cache.put(key, response.clone());
		} catch {
			// Cache full or unavailable: still serve the response.
		}
	}
	return response;
}

/**
 * Answer `<directory>extcs/<id>/<generation>/<key>.js`: the entry's files,
 * joined (one entry's files share their declarations, as most multi-file
 * entries expect). An ISOLATED entry's are the source its world evaluates
 * (worldDefinition); the others' are rewritten as page code and wrapped as
 * a function of `chrome` (none in the MAIN world). Kept in Cache Storage
 * under the route, so the next document's load of it is a cache read, and
 * the browser's code cache keeps its compile.
 */
export async function contentScriptResponse(
	registry: ExtensionRegistry,
	request: Request,
	path: string,
	rewriteJS: (source: string, url: string) => string,
	clientOrigin: ClientOrigin,
): Promise<Response> {
	const module = path.includes('/m/') ? MODULE_ROUTE.exec(path) : null;
	if (module)
		return worldModuleResponse(registry, request, module, await clientOrigin());
	// an injection's script (`x/<key>.js`, prepareExecution) is only ever
	// the kept one; an entry's is built on its first load
	const owner = ownerOfRoute(path);
	if (!owner) return new Response(null, NOT_FOUND_INIT);
	const cache = await caches.open(scriptCache(owner));
	const kept = await cache.match(request.url);
	if (kept) return kept;
	// (an injection's code where no world can be made: sharedInjection)
	const q = request.url.indexOf('?');
	let shared = false;
	if (q !== -1) {
		const qs = request.url.slice(q + 1);
		if (qs === SHARED) {
			shared = true;
		} else if (qs.indexOf('%') !== -1 || qs.charCodeAt(0) === 63) {
			shared = new URLSearchParams(qs).has(SHARED);
		} else {
			const keyLen = SHARED.length;
			const qsLen = qs.length;
			for (
				let idx = qs.indexOf(SHARED);
				idx !== -1;
				idx = qs.indexOf(SHARED, idx + 1)
			) {
				if (idx === 0 || qs.charCodeAt(idx - 1) === 38) {
					const end = idx + keyLen;
					if (
						end === qsLen ||
						qs.charCodeAt(end) === 38 ||
						qs.charCodeAt(end) === 61
					) {
						shared = true;
						break;
					}
				}
			}
		}
	}
	if (shared && isInjectionPrefix(path))
		return sharedInjection(cache, request, rewriteJS);
	const parts = parseEntryRoute(path);
	if (!parts) return new Response(null, NOT_FOUND_INIT);
	const [id, generation, entryKey] = parts;
	await registry.ready();
	const loaded = registry.get(id);
	const entry = loaded
		? registry.entriesOf(loaded).find((candidate) => candidate.key === entryKey)
		: undefined;
	if (!loaded || !entry)
		return new Response('/* no such content script */', NO_SCRIPT_INIT);
	const sources = await Promise.all(
		entry.js.map((file) => registry.source(loaded, file)),
	);
	let joined = sources.length ? sources[0] : '';
	for (let i = 1; i < sources.length; i++) joined += `\n;\n${sources[i]}`;
	const url = extensionURL(
		id,
		!entry.js[0] || entry.js[0].startsWith('\0')
			? 'user_script.js'
			: entry.js[0],
	);
	let body: string;
	try {
		if (entry.world !== 'MAIN' && entry.world !== 'USER_SCRIPT' && !shared)
			return routeResponse(
				worldDefinition(id, entryKey, joined, url),
				request,
				loaded,
				generation,
				cache,
			);
		body = rewriteJS(
			entry.world === 'MAIN' ? joined : isolatedSource(joined),
			url,
		);
	} catch (error) {
		let files = entry.js.length ? entry.js[0] : '';
		for (let i = 1; i < entry.js.length; i++) files += `, ${entry.js[i]}`;
		console.warn(
			`Stomp: the content script ${files} of ${loaded.manifest.name} could not be rewritten:`,
			error,
		);
		body = `throw new SyntaxError(${JSON.stringify(`STomp could not read the content script ${files}`)});`;
	}
	return routeResponse(
		definition(id, entryKey, entry.world, body, false),
		request,
		loaded,
		generation,
		cache,
	);
}

/** an entry's route's script, kept when it is of the extension's generation now */
async function routeResponse(
	script: string,
	request: Request,
	loaded: Loaded,
	generation: string,
	cache: Cache,
): Promise<Response> {
	const response = new Response(script, IMMUTABLE_JS_INIT);
	if (String(loaded.record.generation) === generation) {
		try {
			await cache.put(request.url, response.clone());
		} catch {
			// Cache full or unavailable: still serve the response.
		}
	}
	return response;
}
