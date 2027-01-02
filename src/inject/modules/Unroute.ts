import { serializeCSSURL } from '../../cssURL';
import { originalOf } from '../../cssURLs';
import { originalSource } from '../../functionSource';
import { linkRouteURL, pageBlobURL, parseRoutedURL } from '../../routeURL';
import { workerErrorKey } from '../../transport/messages';
import { beforeFragment, fragmentOf } from '../../urlShape';
import { LINK_SEGMENT } from '../../visited';
import Client from '../Client';
import { blobLoads } from '../dom/blobLoads';
import type DocumentClient from '../dom/Client';
import Module from '../Module';
import { skippedFrames } from '../nativeErrors';
import { LazyWeakMap, LazyWeakSet } from '../ownCollections';
import { placeOf, positionParts } from '../positionParts';
import { reportParts } from '../reportParts';
import type { ReportView } from '../reportsSeen';
import ProxyModule from './Proxy';
import ResourceBufferModule from './ResourceBuffer';

const HAS_OWN = Object.prototype.hasOwnProperty;

/**
 * The proxy origin this context's routes are under. A document's comes
 * from its base URL: an about:srcdoc frame reads its location origin as
 * "null", while its base URL is the parent's routed one. A worker's is its
 * location's, but where that is opaque (a data: worker's), the origin its
 * bundle came from (WorkerClient.bundleOrigin).
 */
let lastClient: Client | undefined;
let lastOrigin = '';
let lastDirectory: string | undefined;
let lastRouted = '';
let lastScope: string | undefined;
let lastScoped = '';

const proxyOrigin = (client: Client) => {
	if (client === lastClient) return lastOrigin;
	const loc = client.global.location;
	const origin = client.isDOM
		? loc.origin !== 'null'
			? loc.origin
			: client.originOf((client as DocumentClient).baseURI)
		: ((client as { bundleOrigin?: string }).bundleOrigin ??
			client.originOf(loc));
	if (origin !== 'null') {
		lastClient = client;
		lastOrigin = origin;
		lastDirectory = lastScope = undefined;
	}
	return origin;
};

/** the proxy-origin prefix every route of this context starts with */
export function routedPrefix(client: Client): string {
	const origin = proxyOrigin(client);
	const directory = client.directory;
	if (client !== lastClient) return origin + directory;
	if (directory !== lastDirectory) {
		lastDirectory = directory;
		lastRouted = origin + directory;
	}
	return lastRouted;
}

/**
 * The proxy-origin prefix of the scope the routed prefix lives under: where
 * the proxy's own files (the inject bundles) are served from.
 */
export function scopePrefix(client: Client): string {
	const origin = proxyOrigin(client);
	const scope = client.scope;
	if (client !== lastClient) return origin + scope;
	if (scope !== lastScope) {
		lastScope = scope;
		lastScoped = origin + scope;
	}
	return lastScoped;
}

/**
 * The origin this realm's blob: URLs are minted under, as the browser has
 * it: a document's own (an about:blank or srcdoc child's inherited one,
 * though its location reads "null"), a worker's location's
 */
export function realmOrigin(client: Client): string {
	return client.isDOM
		? (client as DocumentClient).realOrigin()
		: client.global.location.origin;
}

/**
 * The page's URL for a routed one. A string that is not under the scope
 * comes back as it is; `null` means the proxy's own machinery (an inject
 * bundle under the scope, `whoami` under the address), which no page URL
 * corresponds to.
 */
export function unrouteURL(client: Client, url: string): string | null {
	// a blob: URL the page made carries the proxy origin: the page's is shown
	url = pageBlobURL(url);
	let prefix = routedPrefix(client);
	if (!url.startsWith(prefix)) {
		const scope = scopePrefix(client);
		if (!url.startsWith(scope)) return url;
		// a link's route (src/visited.ts) stands for its URL
		if (
			url.startsWith(LINK_SEGMENT, scope.length) &&
			url.charCodeAt(scope.length + LINK_SEGMENT.length) === 47
		)
			return (
				linkRouteURL(
					url.slice(scope.length + LINK_SEGMENT.length + 1),
					client.codec,
				)?.href ?? null
			);
		// another controller's address (a sibling tab's, or the one an
		// orphaned URL was redirected to): a route all the same, read with
		// this page's codec, which is the one a host uses in practice
		const start = scope.length;
		const limit = Math.min(url.length, start + 32);
		let i = start;
		while (i < limit) {
			const c = url.charCodeAt(i);
			if (
				(c >= 65 && c <= 90) ||
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 45
			) {
				i++;
				continue;
			}
			break;
		}
		if (
			i === start ||
			i >= url.length ||
			url.charCodeAt(i) !== 47 ||
			i + 1 >= url.length ||
			url.charCodeAt(i + 1) === 47 ||
			url.indexOf('/', i + 1) === -1
		) {
			return null;
		}
		prefix = url.slice(0, i + 1);
	}
	try {
		const real = parseRoutedURL(url, client.codec, prefix).url.toString();
		// a url() the CSS rewriter routed keeps the page's token after
		// `#url(` (src/cssURLs.ts): the URL's own fragment is the token's
		const token = url.indexOf('#') !== -1 ? originalOf(url) : null;
		return token ? beforeFragment(real) + fragmentOf(token.url) : real;
	} catch (error) {
		return null;
	}
}

/**
 * The URL a computed style's url() shows for the target the browser has
 * (a route, or a copy, with the page's token after `#url(`): absolute, as
 * natively. A route stands for its real URL; a copy (a document no worker
 * controls) and anything else is the page's token resolved against the
 * document. Null when there is nothing to resolve.
 */
export function computedURL(client: Client, text: string): string | null {
	const marker = text.indexOf('#url(');
	const target = marker === -1 ? text : text.slice(0, marker);
	if (target.startsWith(scopePrefix(client))) return unrouteURL(client, text);
	const original = originalOf(text);
	if (!original) return null;
	try {
		return new URL(original.url, client.url.toString()).href;
	} catch (error) {
		return null;
	}
}

// a stack frame carries `:line:column` after the script URL
const LINE_COLUMN = /(?::\d+){1,2}$/;
// a frame's location always has both, the last two
// a frame line of V8's stack (`    at f (url:1:2)`, `    at url:1:2`)
const FRAME_LINE = /^\s*at\s/;

const escapeRegExp = (value: string): string => {
	let out = '';
	let from = 0;
	for (let i = 0; i < value.length; i++) {
		const c = value.charCodeAt(i);
		if (
			c === 36 ||
			c === 40 ||
			c === 41 ||
			c === 42 ||
			c === 43 ||
			c === 46 ||
			c === 63 ||
			c === 91 ||
			c === 92 ||
			c === 93 ||
			c === 94 ||
			c === 123 ||
			c === 124 ||
			c === 125
		) {
			out += `${value.slice(from, i)}\\${value[i]}`;
			from = i + 1;
		}
	}
	return from === 0 ? value : `${out}${value.slice(from)}`;
};

interface UnroutePatterns {
	routed: string;
	link: string;
	dir: string;
	quotedPath: string;
	origin: string;
	quotedRe: RegExp;
	routedRe: RegExp;
	linkRe: RegExp;
	bothRe: RegExp;
	proxyBlob: string;
	proxyBlobRe: RegExp;
}

const unroutePatterns = new LazyWeakMap<Client, UnroutePatterns>();

/**
 * Every routed URL inside free text (an error stack, a message) replaced by
 * the page's URL. Internal URLs (the inject bundles) are left alone; callers
 * that can drop them do so before formatting.
 *
 * A codec's text may itself end in `:digits` (`:` is one of its characters),
 * so where the route ends is told by where it stands, not by its look: in a
 * frame (a line of V8's stack, or after `@` in Gecko's) the location always
 * ends in `:line:column`, the last two; anywhere else (a message) a URL has
 * none. Reading a route's own `:0` as a column decoded the rest to another
 * URL (`?ms=3009` came back as `?ms=30:1`).
 */
export function unrouteText(
	client: Client,
	text: string,
	/** `text` is one frame (a call site's text): its URLs are locations */
	frame = false,
): string {
	const routed = routedPrefix(client);
	const link = `${scopePrefix(client)}${LINK_SEGMENT}/`;
	const dir = client.directory;
	let entry = unroutePatterns.get(client);
	if (
		!entry ||
		entry.routed !== routed ||
		entry.link !== link ||
		entry.dir !== dir
	) {
		const escDir = escapeRegExp(dir);
		const escRouted = escapeRegExp(routed);
		const escLink = escapeRegExp(link);
		const proxyBlob = `blob:${realmOrigin(client)}/`;
		entry = {
			routed,
			link,
			dir,
			quotedPath: `'${dir}`,
			origin: routed.slice(0, routed.length - dir.length),
			quotedRe: new RegExp(`'(${escDir}[^\\s'"<>]*)'`, 'g'),
			routedRe: new RegExp(`(?:${escRouted})[^\\s()'"<>,]*`, 'g'),
			linkRe: new RegExp(`(?:${escLink})[^\\s()'"<>,]*`, 'g'),
			bothRe: new RegExp(`(?:${escRouted}|${escLink})[^\\s()'"<>,]*`, 'g'),
			proxyBlob,
			proxyBlobRe: new RegExp(escapeRegExp(proxyBlob), 'g'),
		};
		unroutePatterns.set(client, entry);
	}
	// a blob: URL the page made carries the proxy origin: the page's is shown
	if (text.indexOf('blob:') !== -1 && text.includes(entry.proxyBlob)) {
		text = text.replace(entry.proxyBlobRe, `blob:${client.url.url.origin}/`);
	}
	if (text.includes(entry.quotedPath)) {
		const { origin } = entry;
		text = text.replace(entry.quotedRe, (match, path: string) => {
			const real = unrouteURL(client, origin + path);
			return real !== null && real !== origin + path ? `'${real}'` : match;
		});
	}
	// this controller's routes, and a link's (src/visited.ts), which names
	// no controller
	const hasRouted = text.includes(entry.routed);
	const hasLink = text.includes(entry.link);
	if (!hasRouted && !hasLink) return text;
	const pattern =
		hasRouted && hasLink
			? entry.bothRe
			: hasRouted
				? entry.routedRe
				: entry.linkRe;
	return text.replace(pattern, (match, offset: number, whole: string) => {
		let inFrame = frame || (offset > 0 && whole.charCodeAt(offset - 1) === 64);
		if (!inFrame) {
			let pos = whole.lastIndexOf('\n', offset - 1) + 1;
			let nonAscii = false;
			while (pos < offset) {
				const c = whole.charCodeAt(pos);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					pos++;
				} else {
					if (c >= 128) nonAscii = true;
					break;
				}
			}
			if (nonAscii) {
				inFrame = FRAME_LINE.test(whole.slice(pos, offset));
			} else if (
				pos + 3 <= offset &&
				whole.charCodeAt(pos) === 97 &&
				whole.charCodeAt(pos + 1) === 116
			) {
				const after = whole.charCodeAt(pos + 2);
				inFrame =
					after === 32 ||
					after === 9 ||
					after === 10 ||
					after === 13 ||
					after === 12 ||
					after === 11 ||
					(after >= 128 && FRAME_LINE.test(whole.slice(pos, offset)));
			}
		}
		let suffix = '';
		if (inFrame) {
			let i = match.length - 1;
			while (i >= 0) {
				const c = match.charCodeAt(i);
				if (c < 48 || c > 57) break;
				i--;
			}
			if (i < match.length - 1 && i >= 2 && match.charCodeAt(i) === 58) {
				let j = i - 1;
				while (j >= 0) {
					const c = match.charCodeAt(j);
					if (c < 48 || c > 57) break;
					j--;
				}
				if (j < i - 1 && j >= 0 && match.charCodeAt(j) === 58) {
					suffix = match.slice(j);
				}
			}
		}
		const url = match.slice(0, match.length - suffix.length);
		const real = unrouteURL(client, url);
		if (real !== null && real !== url) return real + suffix;
		// not a route as it stands: one with a line and column after all
		const short = LINE_COLUMN.exec(url)?.[0] ?? '';
		const shorter = unrouteURL(client, url.slice(0, url.length - short.length));
		return short && shorter !== null && shorter !== url
			? shorter + short + suffix
			: match;
	});
}

// a url() token whose target is routed and keeps the page's token after
// `#url(`: quoted (cssText), with `&quot;` (markup), or unquoted with escaped
// parentheses (the rewriter's own text)
const ROUTED_CSS_URL =
	/url\((&quot;|["']|)([^"')\s]*?)#url(\\?)\(((?:\\.|&quot;|[^\\)])*?)\3\)\1\)/g;
// an @import's string whose target is routed, the page's string kept after
// `#url(` (the rewriter's own text; a rule's cssText has a url() instead)
function unescapeCssString(s: string): string {
	let bs = s.indexOf('\\');
	if (bs === -1) return s;
	const len = s.length;
	let out = '';
	let last = 0;
	while (bs !== -1 && bs + 1 < len) {
		const next = s.charCodeAt(bs + 1);
		if (next !== 10 && next !== 13 && next !== 0x2028 && next !== 0x2029) {
			out += s.slice(last, bs);
			last = bs + 1;
			bs = s.indexOf('\\', bs + 2);
		} else {
			bs = s.indexOf('\\', bs + 1);
		}
	}
	return last === 0 ? s : out + s.slice(last);
}

function decodeAttrEntities(s: string): string {
	let amp = s.indexOf('&');
	if (amp === -1) return s;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const semi = s.indexOf(';', amp + 1);
		if (semi === -1) break;
		const rStart = amp + 1;
		const rLen = semi - rStart;
		let rep: string | null = null;
		if (rLen === 2) {
			const c0 = s.charCodeAt(rStart);
			const c1 = s.charCodeAt(rStart + 1);
			if (c0 === 108 && c1 === 116) rep = '<';
			else if (c0 === 103 && c1 === 116) rep = '>';
		} else if (rLen === 3) {
			if (
				s.charCodeAt(rStart) === 97 &&
				s.charCodeAt(rStart + 1) === 109 &&
				s.charCodeAt(rStart + 2) === 112
			)
				rep = '&';
		} else if (rLen === 4) {
			const c0 = s.charCodeAt(rStart);
			const c1 = s.charCodeAt(rStart + 1);
			const c2 = s.charCodeAt(rStart + 2);
			const c3 = s.charCodeAt(rStart + 3);
			if (c0 === 113 && c1 === 117 && c2 === 111 && c3 === 116) rep = '"';
			else if (c0 === 110 && c1 === 98 && c2 === 115 && c3 === 112)
				rep = '\u00a0';
		}
		if (rep !== null) {
			out += s.slice(last, amp) + rep;
			last = semi + 1;
			amp = s.indexOf('&', last);
		} else {
			amp = s.indexOf('&', amp + 1);
		}
	}
	return last === 0 ? s : out + s.slice(last);
}

const ROUTED_CSS_STRING = /(?<!\()"([^"\s]*?)#url\(((?:\\.|[^\\)])*?)\)"/g;

/**
 * CSS text (a rule's cssText, a style element's text, serialised markup) with
 * every routed url() replaced by the url() the page wrote, which the rewriter
 * keeps after `#url(` for idempotence. `serialized`: as the browser
 * serialises a parsed url() (a rule's cssText, a style attribute the CSSOM
 * wrote), `url("...")` whatever quotes the page wrote; otherwise the page's
 * own token (the text it wrote). A url() in a serialised attribute (quoted
 * with `&quot;`) is one the CSSOM wrote, since the markers of an attribute
 * the page wrote are folded back before: serialised, and escaped as the
 * markup serializer escapes an attribute value.
 */
export function unrouteCSS(
	client: Client,
	text: string,
	serialized = false,
): string {
	if (!text.includes('#url')) return text;
	const prefix = routedPrefix(client);
	text = text.replace(
		ROUTED_CSS_STRING,
		(match, target: string, token: string) =>
			target.startsWith(prefix) ? unescapeCssString(token) : match,
	);
	return text.replace(
		ROUTED_CSS_URL,
		(match, quote: string, target: string, escape: string, inner: string) => {
			// a route, or the copy of one the inject made for a document no
			// service worker controls (the token stays after the marker)
			if (!target.startsWith(prefix) && !blobLoads.has(target)) return match;
			const markup = quote === '&quot;';
			let token = markup ? decodeAttrEntities(inner) : inner;
			token = unescapeCssString(token);
			if (token.includes('%'))
				try {
					token = decodeURIComponent(token);
				} catch (error) {
					// not percent-encoded
				}
			if (!serialized && !markup) return `url(${token})`;
			const css = serializeCSSURL(`url(${token.trim()})`);
			if (!markup) return css;
			let escaped = '';
			let start = 0;
			for (let i = 0; i < css.length; i++) {
				const c = css.charCodeAt(i);
				let rep: string;
				if (c === 38) rep = '&amp;';
				else if (c === 34) rep = '&quot;';
				else if (c === 160) rep = '&nbsp;';
				else if (c === 60) rep = '&lt;';
				else if (c === 62) rep = '&gt;';
				else continue;
				escaped += css.slice(start, i) + rep;
				start = i + 1;
			}
			return start === 0 ? css : escaped + css.slice(start);
		},
	);
}

/** V8's structured stack frame, the argument of Error.prepareStackTrace */
interface CallSite {
	getFileName(): string | null | undefined;
	getScriptNameOrSourceURL(): string | null | undefined;
	getEvalOrigin(): string | undefined;
	getFunctionName(): string | null;
	isEval(): boolean;
	getLineNumber(): number | null | undefined;
	getColumnNumber(): number | null | undefined;
	getPosition?(): number;
	toString(): string;
}

/** a frame's own `:line:column`, at the end of its text */
const FRAME_PLACE = /:\d+:\d+(\)?)$/;
/** a CallSite's getters of its place, in placeOf's order */
const PLACES = ['getPosition', 'getLineNumber', 'getColumnNumber'];

type PrepareStackTrace = (error: unknown, sites: CallSite[]) => unknown;

/** where an uncaught error is reported from */
export interface ErrorLocation {
	/** the script's URL as the browser has it (a route), or null for none */
	routed: string | null;
	/** the script's URL as the page has it ('' for none, as for eval code) */
	filename: string;
	lineno: number;
	colno: number;
}

const NO_LOCATION: ErrorLocation = {
	routed: null,
	filename: '',
	lineno: 0,
	colno: 0,
};

/**
 * Error events on Worker objects whose worker placed the error at the
 * page's call site (the Worker module keys them): the browser located it in
 * the inject, and an event there carries no error object to tell from.
 */
export const reportedLocations = new LazyWeakMap<object, ErrorLocation>();

/** what an uncaught error's report carries (ErrorEvent, onerror) */
interface ErrorReport {
	message: unknown;
	filename: unknown;
	lineno: unknown;
	colno: unknown;
	error: unknown;
}
const REPORT_KEYS = [
	'message',
	'filename',
	'lineno',
	'colno',
	'error',
] as const;
// an error in a script of another origin fetched without CORS, as reported
const MUTED: ErrorReport = {
	message: 'Script error.',
	filename: '',
	lineno: 0,
	colno: 0,
	error: null,
};
/** a DataCloneError's message: what it was thrown for, the value as text, the verdict */
const UNCLONEABLE = /^([^:]*: )([\s\S]+)( could not be cloned\.)$/;

/** a page's ReportingObserver, as the reports the inject makes reach it (../reportsSeen.ts madeReport) */
export interface MadeObserver {
	callback: Function;
	/** the types it takes, or null for every type */
	types: string[] | null;
	/** it is to be handed the reports made before it first observes */
	buffered: boolean;
	/** the reports the inject made that it is still to be handed */
	pending: unknown[];
}
/** the page's observers, and the reports the inject made (the newest 100) */
export interface MadeReports {
	observers: LazyWeakMap<object, MadeObserver>;
	/** the observers that observe, in the order they started */
	observing: object[];
	buffer: { type: string; report: object }[];
}

/**
 * Strings the browser builds from request URLs come back as the page's URLs:
 * performance entries (name, toJSON, the lists from performance.*,
 * PerformanceObserver and takeRecords, which also drop the inject bundles'
 * entries) and error stacks (V8 through Error.prepareStackTrace, with a
 * page's own formatter still run on cleaned frames and inject frames
 * dropped; engines with a `stack` accessor on Error.prototype through that
 * getter), uncaught errors' reports (ErrorEvent, onerror, a DOMException's
 * message) and Reporting API reports.
 */
export default class UnrouteModule extends Module<Client> {
	apply() {
		this.applyPerformance();
		this.applyErrorStacks();
		this.applyErrorReports();
		this.applyReports();
	}
	applyPerformance() {
		const client = this.client;
		const proxyModule = client.getModule(ProxyModule)!;
		const global = client.global as typeof globalThis & Record<string, any>;
		const { PerformanceEntry, Performance } = global;
		if (!PerformanceEntry || !Performance) return;

		const nameDescriptor = Reflect.getOwnPropertyDescriptor(
			PerformanceEntry.prototype,
			'name',
		)!;
		const nativeName = (entry: PerformanceEntry): string =>
			Reflect.apply(nameDescriptor.get!, entry, []);
		// null for an entry of the proxy's own machinery, and for one the
		// page's resource timing would not have natively (ResourceTiming)
		// The page's URL for an entry's routed name, kept by entry (whose name
		// never changes): ResourceBuffer counts the whole buffer again each
		// time the browser's full buffer drops what waited, which a page
		// that never clears its 250 entries meets with every load. krunk.io's
		// game holds 272 entries, heard about 14 drops a second as a match
		// started, and each count parsed 272 routed URLs (2.1 ms in Chrome)
		const unrouted = new LazyWeakMap<object, string | null>();
		const pageName = (entry: PerformanceEntry): string | null => {
			if (client.unreportedEntry?.(entry)) return null;
			const name = String(nativeName(entry));
			const called = client.calledName?.(name);
			if (called !== undefined) return called;
			let page = unrouted.get(entry);
			if (page === undefined) {
				page = unrouteURL(client, name);
				unrouted.set(entry, page);
			}
			return page;
		};

		Reflect.defineProperty(PerformanceEntry.prototype, 'name', {
			...nameDescriptor,
			get: proxyModule.wrapFunction(
				nameDescriptor.get!,
				(target, that: PerformanceEntry, args) => {
					const name = Reflect.apply(target, that, args);
					return (
						client.calledName?.(String(name)) ??
						unrouteURL(client, String(name)) ??
						name
					);
				},
			),
		});

		// each timing class serialises itself
		for (const name of [
			'PerformanceEntry',
			'PerformanceResourceTiming',
			'PerformanceNavigationTiming',
		]) {
			const prototype = global[name]?.prototype;
			if (!prototype || !HAS_OWN.call(prototype, 'toJSON')) continue;
			prototype.toJSON = proxyModule.wrapFunction(
				prototype.toJSON,
				(target, that, args) => {
					const json: { name?: unknown } = Reflect.apply(target, that, args);
					if (json && typeof json.name === 'string')
						json.name =
							client.calledName?.(json.name) ??
							unrouteURL(client, json.name) ??
							json.name;
					return json;
				},
			);
		}

		const startOf = Reflect.getOwnPropertyDescriptor(
			PerformanceEntry.prototype,
			'startTime',
		)?.get;
		// A load this context made for a document below it that no worker
		// controls (an about:blank frame's fetch, Client.routedFetch) is that
		// document's natively, entry and all: the entry of it here goes to
		// the document it was made for, which shows it as its own, and is
		// none of this page's
		const adopted = new LazyWeakSet<object>();
		const madeForChild = (entry: object): boolean => {
			if (adopted.has(entry)) return true;
			const loads = client.childLoads;
			if (!loads.length || !startOf) return false;
			const name = String(nativeName(entry as PerformanceEntry));
			const start = Reflect.apply(startOf, entry, []) as number;
			const index = loads.findIndex(
				(load) => load.url === name && load.from <= start && start <= load.to,
			);
			if (index === -1) return false;
			const [load] = loads.splice(index, 1);
			adopted.add(entry);
			if (load.of.adoptedLoads.length < 1024) load.of.adoptedLoads.push(entry);
			return true;
		};
		const visibleEntry = (entry: object) =>
			!madeForChild(entry) && (client.admitEntry?.(entry) ?? true);
		const pageEntry = (entry: object) =>
			pageName(entry as PerformanceEntry) !== null && visibleEntry(entry);
		const visible = (entries: PerformanceEntry[]) => {
			const len = entries.length;
			for (let i = 0; i < len; i++) {
				if (!pageEntry(entries[i])) {
					const out = entries.slice(0, i);
					for (let j = i + 1; j < len; j++) {
						if (pageEntry(entries[j])) out.push(entries[j]);
					}
					return out;
				}
			}
			return entries;
		};
		const filterList = <T extends Function>(fn: T) =>
			proxyModule.wrapFunction(fn, (target, that, args) =>
				visible(Reflect.apply(target, that, args)),
			);
		// the page's buffer is counted in the page's entries only, from here
		// on (ResourceBuffer.ts)
		const buffer = client.getModule(ResourceBufferModule);
		buffer?.start(pageEntry);
		/**
		 * `entries` (what the browser's buffer has of the page's, by start
		 * time) with the page's entries that are in its buffer though the
		 * browser's own task has not taken them in yet, and the entries of
		 * the loads an ancestor made for this document, when the read is of
		 * this context's performance object and takes in resources
		 */
		const withWaiting = (
			entries: PerformanceEntry[],
			that: unknown,
			type?: unknown,
			name?: string,
		) => {
			if (
				that !== global.performance ||
				(type !== undefined && type !== 'resource')
			)
				return entries;
			let waiting = (buffer?.read() ?? []) as PerformanceEntry[];
			if (!client.controlled) {
				// (the ancestor's count brought up to now: it gives this
				// document its entries as it hears of them)
				const ancestor = client.controlledClient();
				if (ancestor && ancestor !== client)
					ancestor.getModule(ResourceBufferModule)?.read();
				if (client.adoptedLoads.length)
					waiting = [
						...waiting,
						...(client.adoptedLoads as PerformanceEntry[]),
					];
			}
			if (!waiting.length) return entries;
			if (name !== undefined)
				waiting = waiting.filter((entry) => pageName(entry) === name);
			for (const entry of waiting) {
				if (entries.includes(entry)) continue;
				const start = startOf
					? (Reflect.apply(startOf, entry, []) as number)
					: 0;
				const len = entries.length;
				if (
					!len ||
					!startOf ||
					(Reflect.apply(startOf, entries[len - 1], []) as number) <= start
				) {
					entries.push(entry);
					continue;
				}
				let lo = 0;
				let hi = len - 1;
				while (lo < hi) {
					const mid = (lo + hi) >>> 1;
					if ((Reflect.apply(startOf, entries[mid], []) as number) > start) {
						hi = mid;
					} else {
						lo = mid + 1;
					}
				}
				entries.splice(lo, 0, entry);
			}
			return entries;
		};

		// (an observer's list as the browser has it, for the callbacks below)
		const nativeListEntries =
			global.PerformanceObserverEntryList?.prototype.getEntries;
		for (const prototype of [
			Performance.prototype,
			global.PerformanceObserverEntryList?.prototype,
		]) {
			if (!prototype) continue;
			const getEntries = prototype.getEntries;
			const getEntriesByType = prototype.getEntriesByType;
			prototype.getEntries = proxyModule.wrapFunction(
				getEntries,
				(target, that, args) =>
					withWaiting(visible(Reflect.apply(target, that, args)), that),
			);
			prototype.getEntriesByType = proxyModule.wrapFunction(
				getEntriesByType,
				(target, that, args) => {
					const entries = visible(Reflect.apply(target, that, args));
					// (the browser has read the type: a string here)
					return args[0] === 'resource'
						? withWaiting(entries, that, 'resource')
						: entries;
				},
			);
			prototype.getEntriesByName = proxyModule.wrapFunction(
				prototype.getEntriesByName,
				(target, that, args) => {
					// the native argument check, and the browser's own words
					// for a name that is no string
					if (!args.length || typeof args[0] === 'symbol')
						return Reflect.apply(target, that, args);
					// the page asks by its own URL, which no native entry carries
					const name = `${args[0]}`;
					const typed = args.length > 1 && args[1] !== undefined;
					const type = typed ? `${args[1]}` : undefined;
					const entries: PerformanceEntry[] = typed
						? Reflect.apply(getEntriesByType, that, [type])
						: Reflect.apply(getEntries, that, []);
					let matched = entries;
					if (entries.length) {
						matched = [];
						for (let i = 0; i < entries.length; i++) {
							const entry = entries[i];
							if (pageName(entry) === name && visibleEntry(entry))
								matched.push(entry);
						}
					}
					return withWaiting(matched, that, type, name);
				},
			);
		}

		const NativeObserver = global.PerformanceObserver;
		if (typeof NativeObserver !== 'function') return;
		NativeObserver.prototype.takeRecords = filterList(
			NativeObserver.prototype.takeRecords,
		);
		const typeOf = Reflect.getOwnPropertyDescriptor(
			PerformanceEntry.prototype,
			'entryType',
		)?.get;
		// An observer hears of the proxy's own entries too: a callback whose
		// entries are all the proxy's would be called with an empty list,
		// which the browser never does, and what a buffered observer is told
		// was dropped counts the page's entries only
		global.PerformanceObserver = proxyModule.wrapFunction(
			NativeObserver,
			(target, that, args, newTarget) => {
				// not a constructor call, or not a callback: the browser's error
				if (!newTarget || typeof args[0] !== 'function')
					return newTarget
						? Reflect.construct(target, args, newTarget)
						: Reflect.apply(target, that, args);
				const callback = args[0] as Function;
				args[0] = function (this: unknown, ...called: unknown[]) {
					try {
						const entries: PerformanceEntry[] = Reflect.apply(
							nativeListEntries,
							called[0],
							[],
						);
						if (entries.length && !entries.some(pageEntry)) return;
						const options = called[2] as
							{ droppedEntriesCount?: unknown } | undefined;
						if (
							buffer?.notThePages &&
							options &&
							typeof options.droppedEntriesCount === 'number' &&
							options.droppedEntriesCount > 0 &&
							typeOf &&
							entries.some(
								(entry) => Reflect.apply(typeOf, entry, []) === 'resource',
							)
						)
							options.droppedEntriesCount = Math.max(
								0,
								options.droppedEntriesCount - buffer.notThePages,
							);
					} catch (error) {
						// not the browser's own call: as it came
					}
					return Reflect.apply(callback, this, called);
				};
				return Reflect.construct(target, args, newTarget);
			},
			true,
		);
	}
	/** the first of the page's frames in each error's stack, once formatted */
	#pageSites = new LazyWeakMap<object, ErrorLocation>();
	/**
	 * Where the page's code threw `error`: the first frame of its stack that
	 * is not the inject's. The stack is formatted here if nothing has read it
	 * yet (V8 formats it once, through Error.prepareStackTrace).
	 */
	pageLocation(error: unknown): ErrorLocation | undefined {
		if (
			(typeof error !== 'object' || error === null) &&
			typeof error !== 'function'
		)
			return undefined;
		if (!this.#pageSites.has(error))
			try {
				Reflect.get(error, 'stack');
			} catch (failure) {
				// no stack to read
			}
		return this.#pageSites.get(error);
	}
	/**
	 * Where the page called a hooked method that the browser may answer with
	 * a report (a deprecation's names the script and position of the caller,
	 * which the browser takes to be the hook): the report shows these instead
	 * (applyReports), oldest first.
	 */
	#reportSites: ErrorLocation[] = [];
	/** the first of the page's frames on the stack now, or the one `skip` frames of the page's under it where there is one (applyErrorStacks) */
	#callerLocation?: (skip?: number) => ErrorLocation | undefined;
	/** where the page first opened a synchronous request (noteSynchronousRequest) */
	#synchronousSite?: ErrorLocation;
	/**
	 * The page opens a synchronous request on a document's main thread,
	 * from inside the hook that stands for `open()`: true the first time,
	 * with the page's call site kept. The browser deprecates such a request
	 * and reports it once a page, where it is opened; the page's go through
	 * the bridge, which opens none, so the hook has the browser open one
	 * that is never sent, and the report the browser then makes names the
	 * hook: it shows the place kept here (applyReports).
	 */
	noteSynchronousRequest(): boolean {
		if (this.#synchronousSite) return false;
		this.#synchronousSite = this.#callerLocation?.() ?? NO_LOCATION;
		return true;
	}
	/**
	 * the page's call site, from inside a hook (none: no script of the
	 * page's called it); with `skip`, the call `skip` frames of the page's
	 * under it, where there is one (a handler's caller: the code that
	 * dispatched its event)
	 */
	callerSite(skip?: number): ErrorLocation {
		return this.#callerLocation?.(skip) ?? NO_LOCATION;
	}
	/** note the page's call site, from inside a hook (#reportSites) */
	noteReportSite() {
		if (this.#reportSites.length >= 16) return;
		const site = this.#callerLocation?.();
		if (site) this.#reportSites.push(site);
	}
	// (taken when the module is made: a brand check no trap of a Proxy sees)
	readonly #isError = (
		this.client.global as { Error?: { isError?: (value: unknown) => boolean } }
	).Error?.isError;
	/**
	 * A reported error's own message, with any route in it unrouted, as the
	 * report's message is: the browser's error for a module that fails to
	 * link names the module by its route ("The requested module '...' does
	 * not provide an export named 'x'"). Only an error object itself is
	 * touched (a Proxy of the page's is no error to the brand check, and is
	 * not asked anything), and only a message that names a route changes.
	 */
	#unroutedError(error: unknown): unknown {
		if (!this.#isError?.(error)) return error;
		const message = Reflect.getOwnPropertyDescriptor(
			error as object,
			'message',
		);
		if (!message || typeof message.value !== 'string') return error;
		const unrouted = unrouteText(this.client, message.value);
		if (unrouted !== message.value)
			Reflect.defineProperty(error as object, 'message', {
				...message,
				value: unrouted,
			});
		return error;
	}
	/**
	 * Whether the load of a route of the page's own origin was marked by the
	 * worker as another origin's (redirected through one without CORS): the
	 * ResourceTiming module's observer, which no page's use of its timing
	 * buffer changes (a document's only)
	 */
	opaqueLoad?: (routed: string) => boolean;
	/** a URL of the inject's own (a bundle), which no page URL stands for */
	#isInternal(name: unknown): boolean {
		return (
			typeof name === 'string' &&
			name !== '' &&
			unrouteURL(this.client, name) === null
		);
	}
	/**
	 * Whether the browser mutes errors of the script at `routed`: a classic
	 * script of another real origin fetched without CORS, or one of the
	 * page's own origin whose redirects went through another (Chrome mutes
	 * both, measured on 157). Every route is same-origin for the browser, so
	 * it never mutes one itself. A module is
	 * always fetched with CORS, and a classic script with it when its element
	 * says `crossorigin`.
	 */
	#muted(routed: string | null): boolean {
		const client = this.client;
		if (!routed || !client.isDOM) return false;
		let parsed;
		try {
			parsed = parseRoutedURL(routed, client.codec, routedPrefix(client));
		} catch (error) {
			return false;
		}
		if (
			!parsed.resource.startsWith('js:') ||
			parsed.resource.endsWith('Module')
		)
			return false;
		const real = parsed.url.url;
		const realProtocol = real.protocol;
		if (
			(realProtocol !== 'https:' &&
				realProtocol !== 'http:' &&
				realProtocol !== 'file:') ||
			(real.origin === client.url.url.origin && !this.opaqueLoad?.(routed))
		)
			return false;
		for (const script of client.global.document.querySelectorAll(
			'script[crossorigin]',
		))
			if ((script as HTMLScriptElement).src === real.href) return false;
		return true;
	}
	/**
	 * What an uncaught error's report reads as natively, from what the
	 * browser reported. The browser names the script the error was thrown
	 * from: a route, read back as the page's URL, or the inject's bundle when
	 * a hook called the native API that threw (the hook's frame is the
	 * thrower), placed where the page's code made that call, as natively.
	 * The message is the browser's, with any route in it unrouted. An error
	 * at the window from a script the browser would mute reads as muted.
	 */
	#fixReport(
		native: ErrorReport,
		event: object | undefined,
		atGlobal: boolean,
	): ErrorReport {
		const { filename } = native;
		let location = event ? reportedLocations.get(event) : undefined;
		if (!location && this.#isInternal(filename))
			location = this.pageLocation(native.error) ?? NO_LOCATION;
		// a script that has no file name for the browser and is the page's
		// for its stack: one of the page's markup (see rewriteInlineScripts);
		// and code of the document the inject rewrote (a script of its
		// markup, a handler), which the browser places in what it ran: where
		// its stack's top frame is in the document, placed as its own
		const own = (name: unknown) =>
			!this.client.isWorker &&
			typeof name === 'string' &&
			beforeFragment(name) ===
				beforeFragment(`${this.client.global.location?.href}`);
		if (!location && (filename === '' || own(filename))) {
			const site = this.pageLocation(native.error);
			if (site?.routed && (filename === '' || own(site.routed)))
				location = site;
		}
		const routed = location
			? location.routed
			: typeof filename === 'string'
				? filename
				: null;
		if (atGlobal && this.#muted(routed)) return { ...MUTED };
		return {
			message:
				typeof native.message === 'string'
					? unrouteText(this.client, native.message)
					: native.message,
			filename: location
				? location.filename
				: typeof filename === 'string'
					? (unrouteURL(this.client, filename) ?? filename)
					: filename,
			lineno: location ? location.lineno : native.lineno,
			colno: location ? location.colno : native.colno,
			error: this.#unroutedError(native.error),
		};
	}
	/**
	 * Uncaught errors read as natively: `ErrorEvent` (message, filename,
	 * lineno, colno, error), the arguments of a global `onerror` (an own
	 * property of a window, inherited in a worker) and a DOMException's
	 * message, which the browser writes with the routed URL it refused
	 * (importScripts). A dedicated worker also tells its Worker object where
	 * an error the browser located in the inject came from: the event there
	 * has no error object to find it from.
	 */
	applyErrorReports() {
		const client = this.client;
		const proxyModule = client.getModule(ProxyModule)!;
		const global = client.global as typeof globalThis & Record<string, any>;

		const domMessage = Reflect.getOwnPropertyDescriptor(
			global.DOMException?.prototype ?? {},
			'message',
		);
		if (domMessage?.get)
			Reflect.defineProperty(global.DOMException.prototype, 'message', {
				...domMessage,
				get: proxyModule.wrapFunction(domMessage.get, (target, that, args) => {
					const message = Reflect.apply(target, that, args);
					if (typeof message !== 'string') return message;
					// a value that cannot be cloned is quoted: a function, by
					// its source, which is the page's (src/functionSource.ts)
					const quoted = UNCLONEABLE.exec(message);
					const source = quoted && originalSource(quoted[2]!);
					return unrouteText(
						client,
						source ? `${quoted[1]}${source}${quoted[3]}` : message,
					);
				}),
			});

		const prototype = global.ErrorEvent?.prototype;
		const natives: Partial<Record<keyof ErrorReport, () => unknown>> = {};
		for (const key of REPORT_KEYS) {
			const getter = prototype
				? Reflect.getOwnPropertyDescriptor(prototype, key)?.get
				: undefined;
			if (getter) natives[key] = getter;
		}
		const read = (event: object, key: keyof ErrorReport) =>
			natives[key] ? Reflect.apply(natives[key], event, []) : undefined;
		const nativeTarget = Reflect.getOwnPropertyDescriptor(
			global.Event.prototype,
			'target',
		)?.get;
		const reports = new LazyWeakMap<object, ErrorReport>();
		const reportOf = (event: object): ErrorReport => {
			const known = reports.get(event);
			if (known) return known;
			const target = nativeTarget
				? Reflect.apply(nativeTarget, event, [])
				: null;
			const report = this.#fixReport(
				{
					message: read(event, 'message'),
					filename: read(event, 'filename'),
					lineno: read(event, 'lineno'),
					colno: read(event, 'colno'),
					error: read(event, 'error'),
				},
				event,
				target === global,
			);
			// an event the page made reads its fields before it is dispatched
			if (target !== null) reports.set(event, report);
			return report;
		};
		for (const key of REPORT_KEYS) {
			const getter = natives[key];
			if (!getter) continue;
			const hooked = proxyModule.wrapFunction(getter, (target, that, args) => {
				// the native brand check first
				Reflect.apply(target, that, args);
				return reportOf(that)[key];
			});
			Reflect.defineProperty(prototype, key, {
				...Reflect.getOwnPropertyDescriptor(prototype, key),
				get: hooked,
			});
		}

		let owner: object | null = global;
		let onerror: PropertyDescriptor | undefined;
		while (
			owner &&
			!(onerror = Reflect.getOwnPropertyDescriptor(owner, 'onerror'))
		)
			owner = Reflect.getPrototypeOf(owner);
		if (owner && onerror?.get && onerror.set) {
			let handler: unknown = null;
			const call = (...args: unknown[]) => {
				if (typeof handler !== 'function') return;
				// an ErrorEvent's handler gets its fields, any other event itself
				if (args.length > 1) {
					const report = this.#fixReport(
						{
							message: args[0],
							filename: args[1],
							lineno: args[2],
							colno: args[3],
							error: args[4],
						},
						undefined,
						true,
					);
					args = [
						report.message,
						report.filename,
						report.lineno,
						report.colno,
						report.error,
					];
				}
				return Reflect.apply(handler, global, args);
			};
			const windowSet = onerror.set;
			/** the window's handler becomes `value`, called through `call` */
			const assign = (value: unknown) => {
				handler =
					typeof value === 'function' ||
					(typeof value === 'object' && value !== null)
						? value
						: null;
				Reflect.apply(windowSet, global, [handler === null ? null : call]);
			};
			// what the browser holds is `call` only while the page's handler came
			// through here: one a <body onerror> attribute compiled is the
			// browser's own function, and the page reads that
			const shown = (native: unknown) => (native === call ? handler : native);
			Reflect.defineProperty(owner, 'onerror', {
				...onerror,
				get: proxyModule.wrapFunction(onerror.get, (target, that, args) =>
					shown(Reflect.apply(target, that, args)),
				),
				set: proxyModule.wrapFunction(onerror.set, (target, that, args) => {
					if (that !== global) return Reflect.apply(target, that, args);
					assign(args[0]);
				}),
			});
			// A body's and a frameset's onerror are the window's (the HTML
			// "window-reflecting" handlers): read there, the page got the inject's
			// wrapper where it had set a function on the window, and one set
			// there was not the window's to read
			const ownerDocument = Reflect.getOwnPropertyDescriptor(
				global.Node?.prototype ?? {},
				'ownerDocument',
			)?.get;
			const defaultView = Reflect.getOwnPropertyDescriptor(
				global.Document?.prototype ?? {},
				'defaultView',
			)?.get;
			for (const name of ['HTMLBodyElement', 'HTMLFrameSetElement']) {
				const reflecting = global[name]?.prototype as object | undefined;
				const descriptor =
					reflecting && Reflect.getOwnPropertyDescriptor(reflecting, 'onerror');
				if (
					!reflecting ||
					!descriptor?.get ||
					!descriptor.set ||
					!ownerDocument ||
					!defaultView
				)
					continue;
				Reflect.defineProperty(reflecting, 'onerror', {
					...descriptor,
					get: proxyModule.wrapFunction(descriptor.get, (target, that, args) =>
						shown(Reflect.apply(target, that, args)),
					),
					set: proxyModule.wrapFunction(
						descriptor.set,
						(target, that, args) => {
							// the native getter first: it throws for anything but a body
							Reflect.apply(descriptor.get!, that, []);
							const view = Reflect.apply(
								defaultView,
								Reflect.apply(ownerDocument, that, []),
								[],
							);
							if (view !== global) return Reflect.apply(target, that, args);
							assign(args[0]);
						},
					),
				});
			}
		}

		// the first listener of a dedicated worker, before any of the page's:
		// the message goes ahead of the browser's report on the same queue
		const post = global.postMessage;
		if (!client.isDOM && typeof post === 'function' && natives.filename)
			global.addEventListener('error', (event: Event) => {
				let filename: unknown;
				try {
					filename = read(event, 'filename');
				} catch (error) {
					// an event the page made that is no ErrorEvent
					// (`dispatchEvent(new Event('error'))`): it names no file, and
					// the throw here was reported to the page's onerror as an
					// error of its own
					return;
				}
				if (!this.#isInternal(filename)) return;
				const location = this.pageLocation(read(event, 'error')) ?? NO_LOCATION;
				try {
					Reflect.apply(post, global, [
						{
							[workerErrorKey(client.names.globalName)]: {
								message: read(event, 'message'),
								...location,
							},
						},
					]);
				} catch (error) {
					// the worker is closing
				}
			});
	}
	/**
	 * The page's ReportingObservers and the reports the inject made itself
	 * (its own violations, ../reportsSeen.ts madeReport), which reach them
	 * as the browser's own reach them
	 */
	readonly madeReports: MadeReports = {
		observers: new LazyWeakMap(),
		observing: [],
		buffer: [],
	};
	/**
	 * Reports a page reads through ReportingObserver (a deprecation, an
	 * intervention, a policy violation) name the page's URLs: the report's
	 * `url` (the document's), and the URLs in its body, in their getters and
	 * in toJSON.
	 */
	applyReports() {
		const client = this.client;
		const proxyModule = client.getModule(ProxyModule)!;
		const global = client.global as typeof globalThis & Record<string, any>;
		// The bodies the page sees are hooked from the first reports of their
		// kind (`seen`, below), before the page's callback or takeRecords has
		// them, not by walking the globals here: reading `global[name]` for
		// every exposed `*ReportBody` made each of those interfaces in every
		// frame (frame-cost), and a document that never gets a report of a
		// kind has no body of it to un-route. A report reaches the page only
		// through a ReportingObserver (its callback or takeRecords), both of
		// which pass through `seen` first, so the body's prototype is hooked
		// before the page reads a url on it: the same prototype the walk
		// reached, `global[name].prototype`, taken from the report's body.

		// Report and most bodies are not exposed: their prototypes are taken
		// from the first reports, before the page's callback has them
		const view: ReportView = {
			client,
			proxyModule,
			hooked: new LazyWeakSet<object>(),
			synchronousSite: () => this.#synchronousSite,
			firstSite: () => this.#reportSites[0],
		};
		// (a deferred part, ../reportsSeen.ts: without it, no report reaches
		// the page)
		const seen = (reports: unknown) => reportParts.seen!()(view, reports);
		const Observer = global.ReportingObserver;
		if (typeof Observer !== 'function') return;
		const nativeTakeRecords = Reflect.getOwnPropertyDescriptor(
			Observer.prototype,
			'takeRecords',
		)?.value;
		const madeReports = this.madeReports;
		const { observers } = madeReports;
		if (typeof nativeTakeRecords === 'function')
			Observer.prototype.takeRecords = proxyModule.wrapFunction(
				nativeTakeRecords,
				(target, that, args) => {
					const records = seen(Reflect.apply(target, that, args));
					// and the reports the inject made that it holds
					const pending = observers.get(that)?.pending;
					if (pending?.length && Array.isArray(records)) {
						for (let i = 0; i < pending.length; i++)
							records[records.length] = pending[i];
						pending.length = 0;
					}
					return records;
				},
			);
		// whether each observes, and the reports the inject made that a
		// buffered one is handed as it starts
		for (const name of ['observe', 'disconnect'] as const) {
			const native = Reflect.getOwnPropertyDescriptor(
				Observer.prototype,
				name,
			)?.value;
			if (typeof native === 'function')
				Observer.prototype[name] = proxyModule.wrapFunction(
					native,
					(target, that, args) => {
						const result = Reflect.apply(target, that, args);
						const observer = observers.get(that);
						// (an observer of the page's, made by the part below)
						if (observer)
							reportParts.calls!().observed(madeReports, name, that, observer);
						return result;
					},
				);
		}
		// what a page's observer does past the hooks is a deferred part
		// (../reportsSeen.ts observerCalls): without it no observer is made
		global.ReportingObserver = proxyModule.wrapFunction(
			Observer,
			(target, that, args, newTarget) =>
				// called without new: the browser's TypeError
				newTarget
					? reportParts.calls!().construct(
							madeReports,
							seen,
							target,
							args,
							newTarget,
						)
					: Reflect.apply(target, that, args),
			true,
		);
	}
	applyErrorStacks() {
		const moduleClient = this.client;
		const proxyModule = moduleClient.getModule(ProxyModule)!;
		const ErrorCtor = moduleClient.global.Error as typeof Error & {
			captureStackTrace?: Function;
			prepareStackTrace?: PrepareStackTrace;
		};
		// a realm hooked already: its Error is the page's (below)
		if (errorProxies.has(ErrorCtor)) return;
		const clean = (value: unknown) =>
			typeof value === 'string' ? unrouteText(moduleClient, value) : value;

		const protoStack = Reflect.getOwnPropertyDescriptor(
			ErrorCtor.prototype,
			'stack',
		);
		if (protoStack?.get) {
			// SpiderMonkey: one accessor on the prototype
			Reflect.defineProperty(ErrorCtor.prototype, 'stack', {
				...protoStack,
				get: proxyModule.wrapFunction(protoStack.get, (target, that, args) =>
					clean(Reflect.apply(target, that, args)),
				),
			});
			return;
		}

		// V8: `stack` is an own accessor of every error, so the only hook is
		// the formatter V8 consults when the string is first built
		if (typeof ErrorCtor.captureStackTrace !== 'function') return;

		// a script of the page's markup runs inside the write that loads it,
		// which gives it no file name: it has the source URL the inject names
		// it with (rewriteInlineScripts), the page's URL natively
		const scriptName = (site: CallSite) =>
			site.getFileName() ||
			(site.isEval() ? site.getFileName() : site.getScriptNameOrSourceURL());
		const fileName = (site: CallSite): string | null | undefined => {
			const name = scriptName(site);
			return typeof name === 'string'
				? (unrouteURL(moduleClient, name) ?? name)
				: name;
		};
		// where a frame stands in the page's text, where the map its script's
		// rewrite carries says (../positionParts.ts): offset, line, column. A
		// frame of no file kept may be in code the inject rewrote (an inline
		// script, a handler, eval), whose map is found by its script. `at`:
		// another position in the frame's script
		const placed = (site: CallSite, at = site.getPosition?.()) =>
			placeOf(fileName(site), at, site);
		// a frame's text with its own line and column the page's; for code
		// the page's eval runs, the eval's place too, where the frame below
		// is the call (V8 names the call's place, which is the frame's)
		const placedFrame = (
			site: CallSite,
			text: string,
			index: number,
			sites: CallSite[],
		) => {
			const place = placed(site);
			if (place) text = text.replace(FRAME_PLACE, `:${place[1]}:${place[2]}$1`);
			return placedOrigin(site, text, index, sites);
		};
		// an eval's origin in `text` placed, as the frame below's script has
		// it (../positionMaps.ts placeOrigin)
		const placedOrigin = (
			site: CallSite,
			text: string,
			index: number,
			sites: CallSite[],
		) => {
			const below = sites[index + 1];
			return below && site.isEval()
				? (positionParts
						.maps?.()
						.origin(text, below, fileName(below), placed) ?? text)
				: text;
		};
		// a frame inside the inject bundle: no page URL corresponds to it
		// (or a function the inject made with a realm's Function: its code has
		// no URL, only the source URL the Client gives it, under the scope)
		const isInternal = (site: CallSite) => {
			const name = site.getFileName() ?? site.getScriptNameOrSourceURL();
			return (
				typeof name === 'string' && unrouteURL(moduleClient, name) === null
			);
		};
		// V8 infers a name for an anonymous function from the code around it,
		// and around the page's is the rewriter's (a frame read
		// `$s$j.set2.t$t.<computed>`): no name of the page's, so the frame
		// reads as an anonymous function's
		const { names } = moduleClient;
		const hAccess = names.access;
		const hGlobal = names.globalProxy;
		const hClient = names.client;
		let helperPrefix = hAccess;
		for (let i = 0; i < helperPrefix.length; i++) {
			const c = helperPrefix.charCodeAt(i);
			if (hGlobal.charCodeAt(i) !== c || hClient.charCodeAt(i) !== c) {
				helperPrefix = helperPrefix.slice(0, i);
				break;
			}
		}
		const helperName = (name: unknown) => {
			if (typeof name !== 'string') return false;
			if (helperPrefix && !name.includes(helperPrefix)) return false;
			return (
				name.includes(hAccess) ||
				name.includes(hGlobal) ||
				name.includes(hClient)
			);
		};
		const FRAME = /^(async |new )?(\S+(?: \[as [^\]]*\])?) \((.*)\)$/s;
		const unnamed = (text: string) => {
			const frame = FRAME.exec(text);
			return frame && helperName(frame[2])
				? `${frame[1] ?? ''}${frame[3]}`
				: text;
		};
		// code the page handed to `new Function` or `eval` runs through the
		// inject bundle, so V8 names the bundle as the eval origin of its
		// frames; the page would see its own call site there (the next frame
		// of the page's), or nothing. The bundle lives under the scope, the
		// routes under the address below it: one prefix covers both
		const prefix = scopePrefix(moduleClient);
		const internalURL = new RegExp(
			`${escapeRegExp(prefix)}[^\\s()'"<>,]*`,
			'g',
		);
		const pageCaller = (index: number, sites: CallSite[]) => {
			for (let i = index + 1; i < sites.length; i++) {
				const name = fileName(sites[i]);
				if (typeof name !== 'string' || isInternal(sites[i])) continue;
				const place = placed(sites[i]);
				const line = place ? place[1] : sites[i].getLineNumber();
				const column = place ? place[2] : sites[i].getColumnNumber();
				const caller = sites[i].getFunctionName();
				return {
					location:
						typeof line === 'number'
							? `${name}:${line}${typeof column === 'number' ? `:${column}` : ''}`
							: name,
					name: caller && !helperName(caller) ? caller : '<anonymous>',
				};
			}
			return { location: '<anonymous>', name: '<anonymous>' };
		};
		const isInternalMatch = (match: string) =>
			unrouteURL(moduleClient, match.replace(LINE_COLUMN, '')) === null;
		// the eval origin of a function the page made with `new Function`
		// (the Function module made it, with the realm's eval): natively the
		// page's call, and the frame of such a function reads `eval`
		const internalOrigin = new RegExp(
			`^(async )?(\\S+) \\(eval at \\S+ \\((${internalURL.source})\\)`,
		);
		const cleanFrame = (
			text: string,
			index: number,
			sites: CallSite[],
		): string => {
			if (!text.includes(prefix)) return unrouteText(moduleClient, text, true);
			return unrouteText(
				moduleClient,
				text
					.replace(internalOrigin, (match, async, name, url) => {
						if (!isInternalMatch(url)) return match;
						const caller = pageCaller(index, sites);
						return `${async ?? ''}${name === 'anonymous' ? 'eval' : name} (eval at ${caller.name} (${caller.location})`;
					})
					.replace(internalURL, (match) =>
						isInternalMatch(match) ? pageCaller(index, sites).location : match,
					),
				true,
			);
		};
		// what a page's own formatter sees: the same frame, naming page URLs
		// the sites a page's formatter is given, to tell its own call of this
		// formatter from V8's
		const cleanedSites = new LazyWeakSet<object>();
		const cleanSite = (
			site: CallSite,
			index: number,
			sites: CallSite[],
		): CallSite => {
			const cleaned = new Proxy(site, {
				get: (target, key) => {
					if (key === 'getFileName' || key === 'getScriptNameOrSourceURL')
						return () => fileName(target);
					if (key === 'getFunctionName')
						return () => {
							const name = target.getFunctionName();
							return helperName(name) ? null : name;
						};
					const which = PLACES.indexOf(key as string);
					if (which >= 0) {
						const place = placed(target);
						if (place) return () => place[which];
					}
					if (key === 'getEvalOrigin' || key === 'toString')
						return () => {
							const value = Reflect.apply((target as any)[key], target, []);
							if (typeof value !== 'string') return value;
							return key === 'toString'
								? placedFrame(
										target,
										cleanFrame(unnamed(value), index, sites),
										index,
										sites,
									)
								: placedOrigin(
										target,
										cleanFrame(value, index, sites),
										index,
										sites,
									);
						};
					const value = Reflect.get(target, key, target);
					return typeof value === 'function' ? value.bind(target) : value;
				},
			});
			cleanedSites.add(cleaned);
			return cleaned;
		};
		// Error.prototype.toString, which V8 also uses for the first line. V8
		// takes that line when it makes the error, unless a formatter is
		// installed (this one), which reads the message when the stack is
		// first read. Blink names the call in the message of an error it
		// throws ("Failed to execute 'fetch' on 'Window': ...") after V8 made
		// it, so natively the line of such an error has the message without
		// that; a DOMException is made with the whole message.
		const objectToString = Object.prototype.toString;
		const BINDING_CONTEXT =
			/^Failed to (?:execute '[^']*' on |construct |read the '[^']*' property from |set the '[^']*' property on )'[^']*': /;
		const header = (error: any): string => {
			try {
				const name = error.name === undefined ? 'Error' : String(error.name);
				let message = error.message === undefined ? '' : String(error.message);
				if (
					Reflect.apply(objectToString, error, []) !== '[object DOMException]'
				)
					message = message.replace(BINDING_CONTEXT, '');
				if (name === '') return message;
				if (message === '') return name;
				return `${name}: ${message}`;
			} catch (error) {
				return 'Error';
			}
		};

		// The page's Error (see below) and its own `prepareStackTrace`, which
		// lives here rather than on Error: whatever descriptor the page gave
		// the key, as an own property would hold it
		let pageError: typeof ErrorCtor = ErrorCtor;
		const pageOwn = Object.create(null) as Record<string, unknown>;
		// what an assignment walks past when Error inherits from nothing
		const nothing = Object.create(null) as object;
		const KEY = 'prepareStackTrace';
		// where the page's Error.prepareStackTrace is found: its own, or what
		// Error inherits (natively nothing)
		const pageHolder = (): object | null =>
			Reflect.getOwnPropertyDescriptor(pageOwn, KEY)
				? pageOwn
				: Reflect.getPrototypeOf(ErrorCtor);
		// its value, read on `receiver` (the page's Error, or a subclass)
		const pagePrepare = (receiver: unknown): unknown => {
			const holder = pageHolder();
			return holder === null ? undefined : Reflect.get(holder, KEY, receiver);
		};
		// Error.stackTraceLimit. V8 reads the real Error's (a data property:
		// an accessor or anything but a number captures no stack at all) when
		// it captures a stack, and every frame of the inject's counts, though
		// the formatter below drops them all: the page's own frames fell off the
		// end of a stack that ran through hooks. The real Error holds the
		// page's limit and HEADROOM more, and the formatter cuts what is left
		// to the page's (the one when the error was made, where it is known
		// which). The page reads and writes its own value as an own property
		// of Error holds it, here beside its formatter, unless it made Error
		// keep it for good (`limitPinned`, the real Error then holds it as
		// it is).
		const LIMIT = 'stackTraceLimit';
		const nativeLimit = Reflect.getOwnPropertyDescriptor(ErrorCtor, LIMIT);
		const limiting =
			!!nativeLimit && 'value' in nativeLimit && !!nativeLimit.configurable;
		let limitPinned = false;
		if (limiting) Reflect.defineProperty(pageOwn, LIMIT, nativeLimit);
		// what V8 would read of the page's: an own data property, or one that
		// Error inherits
		const pageLimit = (): unknown => {
			let descriptor = Reflect.getOwnPropertyDescriptor(
				limitPinned ? ErrorCtor : pageOwn,
				LIMIT,
			);
			for (
				let holder = Reflect.getPrototypeOf(ErrorCtor);
				!descriptor && holder;
				holder = Reflect.getPrototypeOf(holder)
			)
				descriptor = Reflect.getOwnPropertyDescriptor(holder, LIMIT);
			return descriptor && 'value' in descriptor ? descriptor.value : undefined;
		};
		// the real one, from the page's (a page that turned stacks off still
		// has them captured for the inject's own use, and reads none)
		const syncLimit = () => {
			if (!limiting || limitPinned) return;
			const limit = pageLimit();
			Reflect.defineProperty(ErrorCtor, LIMIT, {
				value:
					typeof limit === 'number' && limit >= 1 ? limit + HEADROOM : HEADROOM,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		};
		syncLimit();
		// the page's limit once an error of its own was made (the page's
		// Error, a subclass, Error.captureStackTrace): a limit raised around
		// one and put back before its stack is read holds for that stack
		const limits = new WeakMap<object, unknown>();
		const madeWith = <T>(made: T): T => {
			if (
				(typeof made === 'object' && made !== null) ||
				typeof made === 'function'
			)
				Reflect.apply(weakMapSet, limits, [made, pageLimit()]);
			return made;
		};
		// The page's frame that called into the inject, for a hook that has to
		// say where it was called from (noteReportSite): the stack of an error
		// made here, formatted without the page's formatter.
		// (while it does, the frames of the page's it skips, plus one)
		let locating = 0;
		this.#callerLocation = (skip = 0) => {
			const error = new ErrorCtor();
			locating = skip + 1;
			try {
				Reflect.get(error, 'stack');
			} catch (failure) {
				// no stack to read
			} finally {
				locating = 0;
			}
			return this.#pageSites.get(error);
		};
		moduleClient.callerScript = () => {
			const routed = this.#callerLocation?.()?.routed;
			if (!routed) return null;
			try {
				const parsed = parseRoutedURL(
					routed,
					moduleClient.codec,
					routedPrefix(moduleClient),
				);
				// a script's own route (not a document's, whose markup scripts
				// are named for it)
				return parsed.resource.startsWith('js:') ? parsed.url.url.href : null;
			} catch (error) {
				return null;
			}
		};
		const prepare: PrepareStackTrace = (error, sites) => {
			// V8 passes the error and its call sites. A page that calls the
			// formatter it read, to hand off to the one installed before its own,
			// passes what it has (Notion's: the error as `this`, the sites the
			// one argument). Natively there is none before the page's, so such a
			// call gets the default text and does not reach the page's formatter,
			// which would call this one again.
			const fromV8 =
				Array.isArray(sites) && !sites.some((site) => cleanedSites.has(site));
			if (!Array.isArray(sites)) sites = [];
			let shown: CallSite[];
			try {
				shown = [];
				const sLen = sites.length;
				if (sLen > 0) {
					let currInt = isInternal(sites[0]);
					for (let i = 0; i < sLen; i++) {
						const nextInt = i + 1 < sLen ? isInternal(sites[i + 1]) : false;
						const nextName = nextInt
							? (sites[i + 1].getFunctionName() ?? '')
							: '';
						if (
							!currInt &&
							// the arrow the rewriter hands set1 / set2 to write with
							// (`(t$t, t$p, t$v) => t$t[t$p] = t$v`) is in the page's
							// script, and a write it does that throws (a setter, a
							// strict-mode write) has it as a frame of the page's: natively
							// the write is in the page's own function
							!(nextInt && (nextName === 'set1' || nextName === 'set2'))
						) {
							shown.push(sites[i]);
						}
						currInt = nextInt;
					}
				}
			} catch (error) {
				shown = sites;
			}
			// where the page's code threw it, for the error's report
			const first = shown[locating - 1] ?? shown[0];
			if (
				fromV8 &&
				((typeof error === 'object' && error !== null) ||
					typeof error === 'function') &&
				first
			)
				try {
					const routed = scriptName(first);
					const place = placed(first);
					this.#pageSites.set(error, {
						routed: typeof routed === 'string' ? routed : null,
						filename: fileName(first) ?? '',
						lineno: place ? place[1] : (first.getLineNumber() ?? 0),
						colno: place ? place[2] : (first.getColumnNumber() ?? 0),
					});
				} catch (failure) {
					// a frame that cannot say
				}
			const skip =
				typeof error === 'object' && error !== null
					? skippedFrames.get(error)
					: undefined;
			if (skip) shown = shown.slice(skip);
			if (fromV8 && !locating && limiting) {
				const limit =
					typeof error === 'object' &&
					error !== null &&
					Reflect.apply(weakMapHas, limits, [error])
						? Reflect.apply(weakMapGet, limits, [error])
						: pageLimit();
				// (natively no stack was captured, and the formatter not asked)
				if (typeof limit !== 'number') return undefined;
				// (none below one, NaN included; a fraction counts whole frames)
				const kept = limit >= 1 ? limit : 0;
				if (shown.length > kept) shown = shown.slice(0, kept);
			}
			// (a stack the inject formats for itself is not the page's to format)
			const own = fromV8 && !locating ? pagePrepare(pageError) : undefined;
			if (typeof own === 'function') {
				const result = Reflect.apply(own, pageError, [
					error,
					shown.map((site, index) => cleanSite(site, index, shown)),
				]);
				return clean(result);
			}
			let formatted = unrouteText(moduleClient, header(error));
			for (let index = 0; index < shown.length; index++) {
				const site = shown[index];
				formatted += `\n    at ${placedFrame(site, cleanFrame(unnamed(String(site)), index, shown), index, shown)}`;
			}
			return formatted;
		};

		// V8 reads the formatter off the realm's own Error, and natively the
		// page reads the same property (`undefined` until it sets one). Here
		// the page's Error is a Proxy over the real one, and every way a page
		// reaches Error leads to it: the global, `Error.prototype.constructor`
		// and the prototype of TypeError and its siblings. The accessor tells
		// the two readers apart by receiver: V8's is the real Error and gets
		// this formatter, so a formatter the page installs runs on cleaned
		// frames and its result is cleaned too; the page's is the Proxy (or a
		// constructor inheriting from it) and gets its own property or nothing.
		// The Proxy answers for the key's existence the same way; construction,
		// calls and every other property are the real Error's.
		let pinned = false;
		Reflect.defineProperty(ErrorCtor, KEY, {
			configurable: true,
			enumerable: false,
			get(this: unknown) {
				return this === ErrorCtor ? prepare : pagePrepare(this);
			},
			set(this: unknown, value: unknown) {
				if (pinned) {
					Reflect.set(pageOwn, KEY, value);
					return;
				}
				// an assignment as to an object without the accessor: the page's
				// own property, or one the receiver gets
				Reflect.set(
					pageHolder() ?? nothing,
					KEY,
					value,
					this === ErrorCtor ? pageError : this,
				);
			},
		});
		// the page's stackTraceLimit is asked of the page's own, not the real
		const limited = (key: PropertyKey) =>
			key === LIMIT && limiting && !limitPinned;
		// where the page's limit is found: its own, or what Error inherits
		const limitHolder = (): object =>
			Reflect.getOwnPropertyDescriptor(pageOwn, LIMIT)
				? pageOwn
				: (Reflect.getPrototypeOf(ErrorCtor) ?? nothing);
		// An error the page makes: its limit noted once it is made (V8 converts
		// the message and reads the options first). V8 leaves out of the
		// stack every frame down to the one of the constructor it is given
		// as new.target, which is this trap when the page's is its Error (as
		// it is when the page calls Error without `new`): no frame of the
		// inject's is the error's first, which is where the browser places
		// an uncaught one (a frame of the inject's there moved an error of
		// eval code to the page's script). Its `prototype` is Error's, which
		// the error is made with.
		const made = function (
			target: typeof ErrorCtor,
			second: unknown,
			third: unknown,
		) {
			// (a call: `that` and the arguments; a construction: the
			// arguments and new.target)
			const constructing = typeof third === 'function';
			return madeWith(
				Reflect.construct(
					target,
					(constructing ? second : third) as unknown[],
					constructing && third !== pageError ? third : made,
				),
			);
		};
		made.prototype = ErrorCtor.prototype;
		const handler: ProxyHandler<typeof ErrorCtor> = {
			get: (target, key, receiver) =>
				limited(key)
					? Reflect.get(limitHolder(), key, receiver)
					: Reflect.get(target, key, receiver),
			set: (target, key, value, receiver) =>
				limited(key)
					? Reflect.set(limitHolder(), key, value, receiver)
					: Reflect.set(target, key, value, receiver),
			apply: made,
			construct: made,
			has: (target, key) => {
				if (limited(key)) return Reflect.has(limitHolder(), key);
				if (key !== KEY || pinned) return Reflect.has(target, key);
				const holder = pageHolder();
				return holder !== null && Reflect.has(holder, key);
			},
			getOwnPropertyDescriptor: (target, key) =>
				(key !== KEY || pinned) && !limited(key)
					? Reflect.getOwnPropertyDescriptor(target, key)
					: Reflect.getOwnPropertyDescriptor(pageOwn, key),
			defineProperty: (target, key, descriptor) => {
				if (limited(key)) {
					const had = !!Reflect.getOwnPropertyDescriptor(pageOwn, key);
					if (!Reflect.defineProperty(pageOwn, key, descriptor)) return false;
					const defined = Reflect.getOwnPropertyDescriptor(pageOwn, key)!;
					if (!defined.configurable) {
						// kept for good: the real Error holds it as the page has it
						limitPinned = true;
						return Reflect.defineProperty(target, key, defined);
					}
					// (one made anew is listed last, as natively)
					if (!had) Reflect.deleteProperty(target, key);
					syncLimit();
					return true;
				}
				if (key !== KEY || pinned)
					return Reflect.defineProperty(target, key, descriptor);
				if (!Reflect.defineProperty(pageOwn, key, descriptor)) return false;
				const defined = Reflect.getOwnPropertyDescriptor(pageOwn, key)!;
				// a Proxy reports no non-configurable property its target does not
				// have: the page's own replaces the formatter, and this realm's
				// stacks are no longer cleaned
				if (!defined.configurable) {
					pinned = true;
					Reflect.defineProperty(target, key, defined);
				}
				return true;
			},
			deleteProperty: (target, key) => {
				if (limited(key)) {
					if (!Reflect.deleteProperty(pageOwn, key)) return false;
					syncLimit();
					return true;
				}
				return key !== KEY || pinned
					? Reflect.deleteProperty(target, key)
					: Reflect.deleteProperty(pageOwn, key);
			},
			ownKeys: (target) => {
				const keys = Reflect.ownKeys(target);
				const dropLimit =
					limited(LIMIT) && !Reflect.getOwnPropertyDescriptor(pageOwn, LIMIT);
				const dropKey = !pinned;
				const li = dropLimit ? keys.indexOf(LIMIT) : -1;
				const ki = dropKey ? keys.indexOf(KEY) : -1;
				let shown: (string | symbol)[];
				if (li === -1 && ki === -1) {
					shown = keys;
				} else {
					shown = [];
					for (let i = 0; i < keys.length; i++) {
						if (i !== li && i !== ki) shown.push(keys[i]);
					}
				}
				if (pinned) return shown;
				// a property the page made comes after the string keys Error had
				if (Reflect.getOwnPropertyDescriptor(pageOwn, KEY)) {
					const symbol = shown.findIndex((key) => typeof key === 'symbol');
					shown.splice(symbol === -1 ? shown.length : symbol, 0, KEY);
				}
				return shown;
			},
			preventExtensions: (target) => {
				// a non-extensible target's Proxy reports exactly the target's own
				// properties: from here on the accessor shows (it still cleans, and
				// reads and writes the page's own property)
				pinned = true;
				if (limited(LIMIT)) {
					const own = Reflect.getOwnPropertyDescriptor(pageOwn, LIMIT);
					if (own) Reflect.defineProperty(target, LIMIT, own);
					else Reflect.deleteProperty(target, LIMIT);
					limitPinned = true;
				}
				return Reflect.preventExtensions(target);
			},
		};
		// Error.captureStackTrace notes the limit too; with no function of the
		// page's to start after, the stack starts after this one, as it starts
		// after the native's own natively
		const capture = ErrorCtor.captureStackTrace;
		if (limiting && typeof capture === 'function') {
			const hook = {
				captureStackTrace(this: unknown, object: unknown, caller: unknown) {
					const result = Reflect.apply(capture, this, [
						object,
						typeof caller === 'function' ? caller : hook,
					]);
					madeWith(object);
					return result;
				},
			}.captureStackTrace;
			proxyModule.mirrorSource(capture, hook);
			proxyModule.adopt(hook);
			ErrorCtor.captureStackTrace = hook;
		}
		pageError = new Proxy(ErrorCtor, handler);
		errorProxies.add(pageError);
		proxyModule.functionStrings.set(pageError, ErrorCtor.toString());
		const global = moduleClient.global as unknown as Record<string, unknown>;
		const constructor = Reflect.getOwnPropertyDescriptor(
			ErrorCtor.prototype,
			'constructor',
		);
		if (constructor && 'value' in constructor)
			Reflect.defineProperty(ErrorCtor.prototype, 'constructor', {
				...constructor,
				value: pageError,
			});
		const wasm = Reflect.getOwnPropertyDescriptor(global, 'WebAssembly')?.value;
		for (const [holder, names] of [
			[global, ERROR_SUBCLASSES],
			[wasm, WASM_ERRORS],
		] as const) {
			if (typeof holder !== 'object' || holder === null) continue;
			for (const name of names) {
				const ctor = Reflect.getOwnPropertyDescriptor(holder, name)?.value;
				if (
					typeof ctor === 'function' &&
					Reflect.getPrototypeOf(ctor) === ErrorCtor
				)
					Reflect.setPrototypeOf(ctor, pageError);
			}
		}
		const own = Reflect.getOwnPropertyDescriptor(global, 'Error');
		if (own && 'value' in own)
			Reflect.defineProperty(global, 'Error', { ...own, value: pageError });
	}
}

// the constructors whose prototype is Error (a page's `class extends Error`
// is made after the inject, from the page's Error)
const ERROR_SUBCLASSES = [
	'EvalError',
	'RangeError',
	'ReferenceError',
	'SyntaxError',
	'TypeError',
	'URIError',
	'AggregateError',
	'SuppressedError',
];
const WASM_ERRORS = [
	'CompileError',
	'LinkError',
	'RuntimeError',
	'SuspendError',
];
/**
 * How many frames more than the page's Error.stackTraceLimit V8 captures,
 * for the inject's own (applyErrorStacks): a hook is a few, and a stack can
 * run through several. Measured, Chrome 157: an error made 120 frames deep
 * costs about 15 us with a limit of 10 and 21 with one of 30 to 100.
 */
const HEADROOM = 50;
// taken when the bundle loads: the limits a page's errors were made under
// are kept with no method a page could have replaced
const weakMapGet = WeakMap.prototype.get;
const weakMapHas = WeakMap.prototype.has;
const weakMapSet = WeakMap.prototype.set;
// the page's Error of every realm this bundle hooked: one never wraps another
const errorProxies = new WeakSet<object>();
