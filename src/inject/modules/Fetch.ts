import { routeBinary, routeRefused, routeXHR } from '../../routeURL';
import StompURL, { urlLike } from '../../StompURL';
import {
	ABORT_HEADER,
	BYTES_MARKER,
	CORS_MARKER,
	isProxyMetric,
	JAR_MARKER,
	OPAQUE_COPY_HEADER,
	OPAQUE_HEADER,
	OPAQUE_MARKER,
	RESPONSE_TYPE_HEADER,
	siteMetrics,
	TIMING_ONLY_MARKER,
} from '../../transport/messages';
import { fastCanonicalOrigin } from '../../urlShape';
import Client from '../Client';
import Module from '../Module';
import { failsToParse, withStack } from '../nativeErrors';
import { LazyWeakMap, LazyWeakSet } from '../ownCollections';
import { requestRefused } from '../requestVerdict';
import ProxyModule, {
	catchRequiredArguments,
	memberName,
	ownerOf,
} from './Proxy';
import { unrouteURL } from './Unroute';

/**
 * Whether a request header name is one of the proxy's markers (x-stomp-*):
 * the worker trusts those to come from the inject (a copy of a page's load
 * is exempt from CORS as the load it stands for), so a page's own request
 * never carries one
 */
export const isStompHeader = (name: string) =>
	name.length > 8 &&
	(name.charCodeAt(0) | 32) === 120 &&
	name.charCodeAt(1) === 45 &&
	(name.charCodeAt(2) | 32) === 115 &&
	(name.charCodeAt(3) | 32) === 116 &&
	(name.charCodeAt(4) | 32) === 111 &&
	(name.charCodeAt(5) | 32) === 109 &&
	(name.charCodeAt(6) | 32) === 112 &&
	name.charCodeAt(7) === 45;

// The browser's own Headers and Request members, taken when the bundle runs
// (before any page code): a page can replace the prototypes' iterators,
// getters and methods, and the browser reads a request's headers through
// them when it converts an init (`init.headers`, a Request's `headers`
// getter, a Headers' @@iterator)
const NativeProxy = Proxy;
const nativeHeadersForEach = Headers.prototype.forEach;
const nativeHeadersSet = Headers.prototype.set;
const nativeHeadersDelete = Headers.prototype.delete;
const nativeRequestHeaders = Reflect.getOwnPropertyDescriptor(
	Request.prototype,
	'headers',
)!.get!;
const nativeRequestReferrer = Reflect.getOwnPropertyDescriptor(
	Request.prototype,
	'referrer',
)!.get!;
// (a realm of Firefox's has it or not: Firefox 160 makes a fresh profile's
// first page natively, and often the first proxied document of a tab, with
// a Request that has neither body nor duplex, so no request streams, and
// the documents after it with both)
const nativeRequestBody = Reflect.getOwnPropertyDescriptor(
	Request.prototype,
	'body',
)?.get;
const nativeRequestKeepalive = Reflect.getOwnPropertyDescriptor(
	Request.prototype,
	'keepalive',
)!.get!;
const nativeRequestMethod = Reflect.getOwnPropertyDescriptor(
	Request.prototype,
	'method',
)!.get!;
const nativeRequestArrayBuffer = Request.prototype.arrayBuffer;
const nativeResponseArrayBuffer = Response.prototype.arrayBuffer;
const utf8Encoder = new TextEncoder();
const encodeUtf8 = TextEncoder.prototype.encode;
const NativeReadableStream =
	typeof globalThis.ReadableStream === 'function'
		? globalThis.ReadableStream
		: null;
let requestStreamsSupported: boolean | null = null;

/**
 * Whether `value` is a ReadableStream (same-realm or cross-realm).
 */
export function isReadableStream(value: unknown): value is ReadableStream {
	if (typeof value !== 'object' || value === null) return false;
	if (NativeReadableStream && value instanceof NativeReadableStream)
		return true;
	return (
		typeof (value as { getReader?: unknown }).getReader === 'function' &&
		typeof (value as { locked?: unknown }).locked === 'boolean'
	);
}

/**
 * Feature-detect whether this engine supports uploading a ReadableStream body
 * in Request/fetch. WebKit (Safari / WebKitGTK) rejects ReadableStream uploads
 * with NotSupportedError; Firefox either lacks Request.prototype.body or does
 * not read duplex.
 */
function supportsRequestStreams(): boolean {
	if (requestStreamsSupported !== null) return requestStreamsSupported;
	if (!NativeReadableStream || !nativeRequestBody) {
		requestStreamsSupported = false;
		return false;
	}
	try {
		let duplexAccessed = false;
		const hasContentType = new Request('https://a.invalid', {
			method: 'POST',
			body: new NativeReadableStream(),
			get duplex() {
				duplexAccessed = true;
				return 'half';
			},
		} as RequestInit).headers.has('Content-Type');
		requestStreamsSupported = duplexAccessed && !hasContentType;
	} catch {
		requestStreamsSupported = false;
	}
	return requestStreamsSupported;
}

/**
 * Buffer a ReadableStream into a contiguous Uint8Array so engines without
 * stream-upload support (WebKit / Safari) can send the payload bytes.
 */
export async function materializeReadableStream(
	stream: ReadableStream,
): Promise<Uint8Array<ArrayBuffer>> {
	if (NativeReadableStream && stream instanceof NativeReadableStream) {
		const buf = (await Reflect.apply(
			nativeResponseArrayBuffer,
			new Response(stream),
			[],
		)) as ArrayBuffer;
		return new Uint8Array(buf);
	}
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value instanceof Uint8Array) {
				chunks.push(value);
				total += value.byteLength;
			} else if (value instanceof ArrayBuffer) {
				const u8 = new Uint8Array(value);
				chunks.push(u8);
				total += u8.byteLength;
			} else if (ArrayBuffer.isView(value)) {
				const u8 = new Uint8Array(
					value.buffer,
					value.byteOffset,
					value.byteLength,
				);
				chunks.push(u8);
				total += u8.byteLength;
			} else if (typeof value === 'string') {
				const u8 = Reflect.apply(encodeUtf8, utf8Encoder, [value]);
				chunks.push(u8);
				total += u8.byteLength;
			}
		}
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// already released or stream closed
		}
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

const UPLOAD_STREAM_RE = /ReadableStream/i;
const UPLOAD_ERR_RE = /ReadableStream uploading is not supported/i;

/** Whether `error` is a WebKit/engine ReadableStream upload rejection. */
export function isReadableStreamUploadError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false;
	const name = (error as { name?: unknown }).name;
	const message = String((error as { message?: unknown }).message ?? '');
	if (message.length < 14) return false;
	return (
		(name === 'NotSupportedError' &&
			(message.indexOf('ReadableStream') !== -1 ||
				UPLOAD_STREAM_RE.test(message))) ||
		(message.length >= 39 && UPLOAD_ERR_RE.test(message))
	);
}

/** what of a Request an init carries, but its body (bytesInit) */
const INIT_MEMBERS = [
	'method',
	'headers',
	'referrer',
	'referrerPolicy',
	'mode',
	'credentials',
	'cache',
	'redirect',
	'integrity',
	'keepalive',
	'signal',
];

/** `request` (pageRequest's copy) as an init whose body is its bytes */
async function bytesInit(request: Request): Promise<RequestInit> {
	const init: Record<string, unknown> = {
		body: await Reflect.apply(nativeRequestArrayBuffer, request, []),
	};
	for (const key of INIT_MEMBERS)
		init[key] = (request as unknown as Record<string, unknown>)[key];
	return init;
}

/** Materialize a Request or RequestInit with a ReadableStream body into bytes. */
export async function materializeRequestInit(
	init: Request | RequestInit | undefined,
): Promise<RequestInit | undefined> {
	if (!init) return init;
	if (isRequest(init)) return await bytesInit(init);
	if (isReadableStream(init.body)) {
		return {
			...init,
			body: await materializeReadableStream(init.body),
		};
	}
	return init;
}
/**
 * Whether `value` is a Request of any realm, as the browser tells: its own
 * getters check the object's brand, which a Request another window made
 * (an iframe's, the parent's) passes where `instanceof` sees another realm's
 * prototype. fetch and Request take such a request as the request it is,
 * never as the string "[object Request]"
 */
export function isRequest(value: unknown): value is Request {
	if (typeof value !== 'object' || value === null) return false;
	try {
		Reflect.apply(nativeRequestReferrer, value, []);
		return true;
	} catch (error) {
		return false;
	}
}

const nativeHeadersGet = Headers.prototype.get;
const nativeResponseHeaders = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'headers',
)!.get!;
const nativeResponseBody = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'body',
)!.get!;

/**
 * The type a response the page holds has natively: every route is
 * same-origin to the browser, so its own says `basic` for all. Another
 * origin's is `cors`, or `opaque` for a no-cors request, which reads as the
 * browser's opaque response does. A response the inject makes for one the
 * browser would have had from the network (an emulated worker's navigation
 * preload) is `basic`. Kept for every realm of the bundle (a service
 * worker's answer, a response out of the Cache API)
 */
const responseTypes = new LazyWeakMap<Response, 'basic' | 'cors' | 'opaque'>();
/** the page's URL of a response, where the browser has the route */
const responseURLs = new LazyWeakMap<Response, string>();
const nativeUnescape = unescape;

/**
 * The header values the worker noted the bytes of (BYTES_MARKER), as
 * name, bytes, name, bytes; empty for none
 */
function sentBytes(timing: string | null): string[] {
	const bytes: string[] = [];
	const lead = `${BYTES_MARKER};desc="`;
	const at = timing === null ? -1 : timing.lastIndexOf(lead);
	if (at === -1) return bytes;
	const from = at + lead.length;
	const note = timing!.slice(from, timing!.indexOf('"', from));
	let start = 0;
	for (;;) {
		const sp = note.indexOf(' ', start);
		const end = sp === -1 ? note.length : sp;
		const colon = note.indexOf(':', start);
		if (colon !== -1 && colon < end) {
			bytes.push(
				note.slice(start, colon),
				nativeUnescape(note.slice(colon + 1, end)),
			);
		} else {
			bytes.push(
				note.slice(start, end - 1),
				nativeUnescape(note.slice(start, end)),
			);
		}
		if (sp === -1) break;
		start = sp + 1;
	}
	return bytes;
}

/** responses that came with RESPONSE_TYPE_HEADER, which the page never sees */
const marked = new LazyWeakSet<Response>();

export function withoutProxyMetrics(value: string): string | null {
	let kept = '';
	let hasKept = false;
	let start = 0;
	const len = value.length;
	while (start <= len) {
		let comma = value.indexOf(',', start);
		if (comma === -1) comma = len;
		const metric = value.slice(start, comma);
		const semi = metric.indexOf(';');
		const name = (semi === -1 ? metric : metric.slice(0, semi)).trim();
		if (name === TIMING_ONLY_MARKER) return null;
		if (!isProxyMetric(name)) {
			kept = hasKept ? `${kept},${metric}` : metric;
			hasKept = true;
		}
		if (comma === len) break;
		start = comma + 1;
	}
	return hasKept ? siteMetrics(kept.trim()) : null;
}

/** a response's body stream as the browser has it, whatever its type reads as */
export const nativeBodyOf = (response: Response) =>
	Reflect.apply(nativeResponseBody, response, []) as ReadableStream | null;

/** the type a response reads as to the page */
export const recordedType = (response: Response) => responseTypes.get(response);

/** the page's URL a response reads as, when it is not the browser's */
export const recordedURL = (response: Response) => responseURLs.get(response);

/** record what a response reads as to the page */
export function recordResponse(
	response: Response,
	type: 'basic' | 'cors' | 'opaque' | undefined,
	url?: string,
) {
	if (type !== undefined) responseTypes.set(response, type);
	if (url !== undefined) responseURLs.set(response, url);
}

/**
 * A response that says what it is (RESPONSE_TYPE_HEADER: an emulated
 * service worker's answer, one the Cache API kept) is recorded so, the
 * header hidden from the page; false for any other
 */
export function adoptTypeMark(response: Response): boolean {
	let headers: Headers;
	try {
		headers = Reflect.apply(nativeResponseHeaders, response, []) as Headers;
	} catch (error) {
		// not a Response (a worker's synchronous XMLHttpRequest makes its own)
		return false;
	}
	// the worker's Server-Timing metrics (resource timing's marks) are the
	// proxy's: the page reads the response's headers without them, and a
	// site's own metric named like one as the site named it
	const timing = Reflect.apply(nativeHeadersGet, headers, ['server-timing']) as
		string | null;
	if (timing?.includes('stomp-')) marked.add(response);
	const mark = Reflect.apply(nativeHeadersGet, headers, [
		RESPONSE_TYPE_HEADER,
	]) as string | null;
	if (mark === null) return false;
	const space = mark.indexOf(' ');
	const type = space === -1 ? mark : mark.slice(0, space);
	const url = space === -1 ? '' : mark.slice(space + 1);
	marked.add(response);
	recordResponse(
		response,
		type === 'cors' || type === 'opaque' ? type : 'basic',
		url || undefined,
	);
	return true;
}

/**
 * The hosts whose Set-Cookie headers changed the jar on the way to
 * `response` (JAR_MARKER), none for any other response
 */
const JAR_LEAD = `${JAR_MARKER};desc="`;

export function jarChanges(response: Response): string[] {
	try {
		const headers = Reflect.apply(nativeResponseHeaders, response, []);
		const timing = Reflect.apply(nativeHeadersGet, headers, [
			'server-timing',
		]) as string | null;
		if (timing === null) return [];
		const at = timing.lastIndexOf(JAR_LEAD);
		if (at === -1) return [];
		const from = at + JAR_LEAD.length;
		const end = timing.indexOf('"', from);
		if (end === -1) return timing.slice(from, -1).split(' ');
		if (end === from) return [''];
		const out: string[] = [];
		let pos = from;
		for (;;) {
			const sp = timing.indexOf(' ', pos);
			if (sp === -1 || sp >= end) {
				out.push(timing.slice(pos, end));
				break;
			}
			out.push(timing.slice(pos, sp));
			pos = sp + 1;
		}
		return out;
	} catch (error) {
		// not a Response (a worker's synchronous XMLHttpRequest makes its own)
		return [];
	}
}

/**
 * Whether the worker answered a copy the inject asked for (a granted
 * request) as one the page may not read: another origin's no-cors load
 * (OPAQUE_COPY_HEADER)
 */
export function opaqueCopy(response: Response): boolean {
	try {
		const headers = Reflect.apply(nativeResponseHeaders, response, []);
		return (
			Reflect.apply(nativeHeadersGet, headers, [OPAQUE_COPY_HEADER]) ===
			'opaque'
		);
	} catch (error) {
		return false;
	}
}

/**
 * Whether the worker marked a response as another origin's data whatever its
 * URL (OPAQUE_MARKER: a no-cors chain that went through another origin)
 */
export function opaqueMarked(response: Response): boolean {
	return hasMark(response, OPAQUE_MARKER);
}

const isMetricWs = (c: number): boolean =>
	c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;

/** whether a Server-Timing header value carries a metric named `mark` */
function hasMetricName(value: string, mark: string): boolean {
	if (value.indexOf(mark) === -1) return false;
	const len = value.length;
	const markLen = mark.length;
	let pos = 0;
	while (pos <= len) {
		const comma = value.indexOf(',', pos);
		const partEnd = comma === -1 ? len : comma;
		const semi = value.indexOf(';', pos);
		const nameEndRaw = semi !== -1 && semi < partEnd ? semi : partEnd;
		let s = pos;
		let e = nameEndRaw;
		while (s < e && isMetricWs(value.charCodeAt(s))) s++;
		while (e > s && isMetricWs(value.charCodeAt(e - 1))) e--;
		if (
			e - s > markLen &&
			(value.charCodeAt(s) > 127 || value.charCodeAt(e - 1) > 127)
		) {
			if (value.slice(s, e).trim() === mark) return true;
		} else if (e - s === markLen && value.indexOf(mark, s) === s) {
			return true;
		}
		if (comma === -1) break;
		pos = comma + 1;
	}
	return false;
}

/** whether the worker's answer carries its Server-Timing mark `mark` */
function hasMark(response: Response, mark: string): boolean {
	try {
		const headers = Reflect.apply(nativeResponseHeaders, response, []);
		const timing = Reflect.apply(nativeHeadersGet, headers, [
			'server-timing',
		]) as string | null;
		return timing !== null && hasMetricName(timing, mark);
	} catch (error) {
		return false;
	}
}

const nativeResponseStatus = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'status',
)!.get!;
const nativeResponseStatusText = Reflect.getOwnPropertyDescriptor(
	Response.prototype,
	'statusText',
)!.get!;

/**
 * A response the Cache API is given, as it must keep it: one whose type is
 * recorded (`cors` or `opaque` where the browser has a `basic` one, `basic`
 * where it has a `default` one) is kept with the mark of what it is (RESPONSE_TYPE_HEADER), which a match reads back
 * (adoptTypeMark). Any other goes as it is
 */
export function cacheableResponse(response: unknown): unknown {
	if (!(response instanceof Response)) return response;
	const type = responseTypes.get(response);
	if (type === undefined) return response;
	const headers = new Headers(
		Reflect.apply(nativeResponseHeaders, response, []) as Headers,
	);
	headers.set(
		RESPONSE_TYPE_HEADER,
		`${type} ${responseURLs.get(response) ?? ''}`,
	);
	const status = Reflect.apply(nativeResponseStatus, response, []) as number;
	return new Response(
		status === 204 || status === 205 || status === 304
			? null
			: nativeBodyOf(response),
		{
			status,
			statusText: Reflect.apply(
				nativeResponseStatusText,
				response,
				[],
			) as string,
			headers,
		},
	);
}

/** the names and values of a real Headers, read by the browser's own method */
function entriesOf(headers: Headers): [string, string][] {
	const entries: [string, string][] = [];
	Reflect.apply(nativeHeadersForEach, headers, [
		(value: string, name: string) => entries.push([name, value]),
	]);
	return entries;
}

/**
 * A request's headers as the page made them, without the proxy's markers,
 * as a record with no prototype: the browser converts a record by its own
 * properties, so nothing the page replaced adds a header to it
 */
export function pageHeaderRecord(
	headers: Headers,
	add?: Record<string, string>,
): Record<string, string> {
	const record = Object.create(null) as Record<string, string>;
	for (const [name, value] of entriesOf(headers))
		if (!isStompHeader(name)) record[name] = value;
	if (add) {
		const hasOwn = Object.prototype.hasOwnProperty;
		for (const name in add)
			if (hasOwn.call(add, name)) record[name] = add[name];
	}
	return record;
}

/**
 * A copy of a page's Request whose headers are the page's without the
 * proxy's markers, plus `add`: inside (where a Request made from it reads
 * them) and as its own `headers` (where an init dictionary is read, past
 * the prototype's getter the page may have replaced)
 */
export function pageRequest(
	request: Request,
	add?: Record<string, string>,
): Request {
	const copy = new Request(request);
	const inside = Reflect.apply(nativeRequestHeaders, copy, []) as Headers;
	for (const [name] of entriesOf(inside))
		if (isStompHeader(name)) Reflect.apply(nativeHeadersDelete, inside, [name]);
	if (add) {
		const hasOwn = Object.prototype.hasOwnProperty;
		for (const name in add)
			if (hasOwn.call(add, name))
				Reflect.apply(nativeHeadersSet, inside, [name, add[name]]);
	}
	Reflect.defineProperty(copy, 'headers', {
		value: pageHeaderRecord(inside),
		configurable: true,
	});
	// and the referrer the browser has (a route), which the prototype's
	// getter shows the page as its own URL
	const ref = Reflect.apply(nativeRequestReferrer, copy, []) as string;
	Reflect.defineProperty(copy, 'referrer', {
		value: ref,
		configurable: true,
	});
	// an explicit referrer: '' suppresses Referer even when the worker
	// falls back to the client URL for stripped browser referrers
	if (ref === '')
		Reflect.defineProperty(copy, 'referrerPolicy', {
			value: 'no-referrer',
			configurable: true,
		});
	return copy;
}

/** an id for a request the page may abort */
const abortId = () =>
	typeof crypto !== 'undefined' && 'randomUUID' in crypto
		? crypto.randomUUID()
		: `${Date.now()}-${Math.random()}`;

/**
 * Report a request of the page's for `url` that a report-only policy of
 * its connect-src refuses (src/csp.ts), `times` events as the browser fires
 * them: a document's client does (DocumentClient.reportRefusal)
 */
export function reportOnly(client: Client, url: URL, times: number) {
	(
		client as {
			reportRefusal?: (
				directive: string,
				url: URL,
				navigation: boolean,
				times: number,
			) => void;
		}
	).reportRefusal?.('connect-src', url, false, times);
}

export default class FetchModule extends Module<Client> {
	apply() {
		const client = this.client;
		const realm = client.global;
		const proxyModule = client.getModule(ProxyModule)!;

		const eventSourceURLs = new LazyWeakMap<EventSource, string>();

		realm.EventSource = proxyModule.wrapFunction(
			realm.EventSource,
			(target, that, args, newTarget) => {
				catchRequiredArguments(args.length, 1, 'EventSource', 'constructor');

				// a URL that does not parse: the browser's own SyntaxError, which
				// names the URL as the page wrote it
				const text = String(args[0]);
				if (failsToParse(client, text)) {
					const next = args.slice();
					next[0] = text;
					return Reflect.construct(target, next, newTarget || target);
				}
				const url = client.encodingParse(text, client.baseHref);

				// one a worker's policy refuses fails as the browser fails it
				// (requestVerdict, which reports it with no sourceFile, as
				// Chrome reports an EventSource's). The page's init goes with
				// it: `withCredentials` is what makes the request one with
				// credentials (cookies to another origin)
				const resource = new StompURL(url, client.url);
				const next = args.slice();
				next[0] = requestRefused(client, 'connect-src', url, 1, false)
					? routeRefused(resource, true)
					: routeBinary(resource);
				const result = Reflect.construct(target, next, newTarget || target);

				eventSourceURLs.set(result, url.toString());
				reportOnly(client, url, 1);

				return result;
			},
			true,
		);

		Reflect.defineProperty(realm.EventSource.prototype, 'url', {
			configurable: true,
			enumerable: true,
			get: client
				.getModule(ProxyModule)!
				.wrapFunction(
					Reflect.getOwnPropertyDescriptor(realm.EventSource.prototype, 'url')!
						.get!,
					(target, that, args) => {
						if (eventSourceURLs.has(that)) {
							return eventSourceURLs.get(that);
						} else {
							return Reflect.apply(target, that, args);
						}
					},
				),
		});

		// A message of an EventSource names the origin of the stream's URL,
		// and every routed stream's is the proxy's: the page reads the real
		// one, in documents and workers alike. (After a redirect the browser
		// names the last URL's origin, which only the worker knows: this is
		// the first one's.) An event the page made itself and dispatched on
		// the source keeps what the page gave it.
		const messageOrigin = Reflect.getOwnPropertyDescriptor(
			realm.MessageEvent.prototype,
			'origin',
		);
		const nativeEventTarget = Reflect.getOwnPropertyDescriptor(
			realm.Event.prototype,
			'target',
		)?.get;
		if (messageOrigin?.get && nativeEventTarget)
			Reflect.defineProperty(realm.MessageEvent.prototype, 'origin', {
				...messageOrigin,
				get: proxyModule.wrapFunction(
					messageOrigin.get,
					(target, that: MessageEvent, args) => {
						const origin = Reflect.apply(target, that, args);
						if (!that.isTrusted) return origin;
						const url = eventSourceURLs.get(
							Reflect.apply(nativeEventTarget, that, []) as EventSource,
						);
						if (url === undefined) return origin;
						const fast = fastCanonicalOrigin(url);
						if (fast !== null) return fast;
						if (!url || url.indexOf(':') === -1 || url === 'about:blank')
							return origin;
						try {
							return new URL(url).origin;
						} catch {
							return origin;
						}
					},
				),
			});

		const nativeResponseURL = Reflect.getOwnPropertyDescriptor(
			realm.Response.prototype,
			'url',
		)!.get!;
		Reflect.defineProperty(realm.Response.prototype, 'url', {
			configurable: true,
			enumerable: true,
			get: proxyModule.wrapFunction(nativeResponseURL, (target, that, args) => {
				if (responseURLs.has(that)) {
					return responseURLs.get(that);
				}
				// a response that came back from the Cache API or a clone the
				// page made: its URL is the routed one it was fetched from
				const url = Reflect.apply(<Function>target, that, args);
				return typeof url === 'string' ? (unrouteURL(client, url) ?? url) : url;
			}),
		});

		// over the URL's readback above
		this.hookResponses();

		// Response.redirect(url) resolves a relative URL against the page's
		// own, where the browser's base is the route (its Location header
		// would name the proxy)
		realm.Response.redirect = proxyModule.wrapFunction(
			realm.Response.redirect,
			(target, that, args) => {
				if (!args.length) return Reflect.apply(target, that, args);
				let location: string;
				try {
					location = new URL(String(args[0]), client.baseHref).href;
				} catch (error) {
					throw new realm.TypeError(
						"Failed to execute 'redirect' on 'Response': Invalid URL",
					);
				}
				const next = args.slice();
				next[0] = location;
				return Reflect.apply(target, that, next);
			},
		);

		/**
		 * An init whose `referrer` the browser can take. The page names a URL
		 * of its own: one of its origin goes as its route (same-origin to the
		 * browser, and the worker reads the real one back), one of another
		 * origin is the client's default, as natively, where the browser would
		 * have taken a URL that happens to be of the proxy's origin. One that
		 * does not parse is the TypeError the browser throws (`failed` is how
		 * its message begins). The init is read through, not copied: it may
		 * be a Request, whose members are its prototype's getters.
		 */
		const pageReferrer = <T extends RequestInit | undefined>(
			init: T,
			failed: string,
		): T => {
			if (init === undefined || init === null || typeof init !== 'object')
				return init;
			const given = (init as RequestInit).referrer;
			if (given === undefined) return init;
			const referrer = String(given);
			if (referrer === '' || referrer === 'about:client') return init;
			let requested: URL;
			try {
				requested = new URL(referrer, client.baseHref);
			} catch (error) {
				throw new realm.TypeError(
					`${failed}: Referrer '${referrer}' is not a valid URL.`,
				);
			}
			const taken =
				requested.origin === client.url.url.origin
					? routeXHR(new StompURL(requested, client.url))
					: 'about:client';
			return new NativeProxy(init as RequestInit & object, {
				get: (target, key) =>
					key === 'referrer' ? taken : Reflect.get(target, key, target),
			}) as T;
		};
		const fetchFailed = `Failed to execute 'fetch' on '${
			client.isWorker ? 'WorkerGlobalScope' : 'Window'
		}'`;

		realm.Request = proxyModule.wrapFunction(
			realm.Request,
			(target, _that, args, newTarget) => {
				if (args.length === 0) {
					throw withStack(
						new realm.TypeError(
							"Failed to construct 'Request': 1 argument required, but only 0 present.",
						),
					);
				}

				// a Request given as the input is copied as it is (its URL was
				// resolved when it was made); anything else is a URL string to
				// resolve against the page's real URL, which String(Request) is not
				let input: Request | URL;
				if (isRequest(args[0])) input = args[0];
				else {
					const text = String(args[0]);
					try {
						input = new URL(text, client.baseHref);
					} catch (error) {
						// a URL that does not parse against the page's (a relative
						// one in a data: worker, whose origin is opaque) throws
						// Request's own error, not URL's
						throw new realm.TypeError(
							`Failed to construct 'Request': Failed to parse URL from ${text}`,
						);
					}
				}
				return Reflect.construct(
					target,
					[input, pageReferrer(args[1], "Failed to construct 'Request'")],
					newTarget,
				);
			},
			true,
		);
		// (the fetch hook makes its own, whatever the page puts on the window)
		const PageRequest = realm.Request;

		// a Request's referrer is a route to the browser (pageReferrer): the
		// page reads the URL it gave
		const referrerDescriptor = Reflect.getOwnPropertyDescriptor(
			realm.Request.prototype,
			'referrer',
		)!;
		Reflect.defineProperty(realm.Request.prototype, 'referrer', {
			...referrerDescriptor,
			get: proxyModule.wrapFunction(
				referrerDescriptor.get!,
				(target, that, args) => {
					const referrer = Reflect.apply(target, that, args);
					if (
						typeof referrer !== 'string' ||
						referrer === '' ||
						referrer === 'about:client'
					)
						return referrer;
					return unrouteURL(client, referrer) ?? referrer;
				},
			),
		});

		// a Request's own URL: the browser fetches that, whatever `url` the
		// page has defined on the object (YouTube shadows a data: Request's
		// url and method to see whether fetch reads them)
		const nativeRequestURL = Reflect.getOwnPropertyDescriptor(
			realm.Request.prototype,
			'url',
		)!.get!;
		const nativeRequestMode = Reflect.getOwnPropertyDescriptor(
			realm.Request.prototype,
			'mode',
		)!.get!;

		const nativeResponseType = Reflect.getOwnPropertyDescriptor(
			realm.Response.prototype,
			'type',
		)!.get!;

		// (where the browser has it: the window itself, a worker scope's
		// prototype)
		ownerOf(realm, 'fetch').fetch = proxyModule.wrapFunction(
			realm.fetch,
			async (target, that, args) => {
				// nothing to fetch: the browser's own rejection
				if (!args.length) return await Reflect.apply(target, that, args);
				// called on something that is not this scope (fetch.call(o)):
				// the browser says whether it takes the receiver, asked with
				// no argument, which fetches nothing and rejects either way
				if (that !== undefined && that !== null && that !== realm) {
					const refusal = (await Reflect.apply(target, that, []).then(
						() => null,
						(error: unknown) => error,
					)) as Error | null;
					if (String(refusal?.message).endsWith('Illegal invocation'))
						return await Reflect.apply(target, that, args);
				}
				let init: RequestInit;
				let url: urlLike;

				let request = isRequest(args[0]) ? args[0] : null;
				// fetch(request, init) is a fetch of `new Request(request, init)`:
				// what the init names replaces the request's (its method, body,
				// headers, signal), which reading the request alone would drop
				if (request && args[1] !== undefined && args[1] !== null) {
					let overrideInit = args[1];
					if (
						!supportsRequestStreams() &&
						typeof overrideInit === 'object' &&
						isReadableStream((overrideInit as RequestInit).body)
					) {
						overrideInit = {
							...overrideInit,
							body: await materializeReadableStream(
								(overrideInit as RequestInit).body as ReadableStream,
							),
						};
					}
					request = new PageRequest(request, overrideInit);
				}
				if (request) {
					url = new URL(Reflect.apply(nativeRequestURL, request, []) as string);
					init = request;
				} else {
					// a URL that does not parse: the browser's own rejection, which
					// names the URL as the page wrote it
					const text = String(args[0]);
					if (args.length && failsToParse(client, text)) {
						const next = args.slice();
						next[0] = text;
						return await Reflect.apply(target, that, next);
					}
					url = new URL(text, client.baseHref);
					// a URL with credentials is no request: the browser's own
					// TypeError, which the route (it has none) would not get
					if (url.username !== '' || url.password !== '')
						throw new realm.TypeError(
							`${fetchFailed}: Request cannot be constructed from a URL that includes credentials: ${url.href}`,
						);
					init = args[1];
				}
				// the request's mode, which decides the response's type
				const mode = request
					? (Reflect.apply(nativeRequestMode, request, []) as RequestMode)
					: ((args[1] as RequestInit | undefined)?.mode ?? 'cors');

				// one a worker's policy refuses (requestVerdict, which reports it
				// as the browser does: twice for a report-only policy alone) fails
				// as the browser fails it, with its own TypeError
				if (requestRefused(client, 'connect-src', url, 2))
					return await fetch(routeRefused(new StompURL(url, client.url)));
				const protocol = url.protocol;
				if (
					protocol !== 'https:' &&
					protocol !== 'http:' &&
					protocol !== 'file:'
				) {
					// a page-origin blob: URL is fetched as the browser's (another
					// site's, as no URL: src/inject/modules/ObjectURL.ts)
					const browserURL = routeXHR(new StompURL(url, client.url));
					// a Request of a URL the browser can fetch as it is goes as
					// itself: as an init its members would be read through the
					// getters the page may have put on it
					if (request && browserURL === url.href) return await fetch(request);
					return await fetch(browserURL, init);
				}
				// a report-only policy's refusal (an enforced one is the
				// worker's): a fetch is judged twice natively
				reportOnly(client, url, 2);

				// an explicit referrer is a page URL (a Request's was taken when
				// it was made)
				if (!request) init = pageReferrer(init, fetchFailed);
				// the proxy's own headers: an abort never reaches the worker on its
				// own, so the request carries an id and the abort is posted to the
				// worker under it; a request of an opaque origin goes as one
				const add: Record<string, string> = {};
				const signal = init?.signal;
				let aborted: string | null = null;
				if (signal) aborted = add[ABORT_HEADER] = abortId();
				if (client.opaqueRequests) add[OPAQUE_HEADER] = '1';
				// what goes out: the page's headers without the proxy's markers
				// (the worker trusts those), the proxy's own added
				if (isRequest(init)) {
					init = pageRequest(init, add);
				} else {
					const nextInit: RequestInit = init ? { ...init } : {};
					if (init?.referrer !== undefined && String(init.referrer) === '') {
						nextInit.referrerPolicy = 'no-referrer';
					}
					nextInit.headers = pageHeaderRecord(
						new Headers(init?.headers ?? undefined),
						add,
					);
					init = nextInit;
				}
				// A Request handed on as the init gives the browser its body as
				// a stream, which a no-cors or keepalive request may not have
				// (natively its body keeps its bytes, and goes): such a body goes
				// as its bytes (npr.org's GeoEdge reports, a no-cors POST Request);
				// WebKit (Safari / WebKitGTK) rejects all ReadableStream uploads
				// with NotSupportedError (e.g. Google's POST batchexecute), and
				// Firefox lacks Request.prototype.body, so on engines without
				// stream-upload support every Request with a body or init with a
				// ReadableStream body is materialized to bytes first.
				const streamUploadUnsupported = !supportsRequestStreams();
				if (
					isRequest(init) &&
					(nativeRequestBody
						? (streamUploadUnsupported ||
								mode === 'no-cors' ||
								Reflect.apply(nativeRequestKeepalive, init, [])) &&
							Reflect.apply(nativeRequestBody, init, []) !== null
						: (() => {
								const method = Reflect.apply(
									nativeRequestMethod,
									init,
									[],
								) as string;
								return method !== 'GET' && method !== 'HEAD';
							})())
				)
					init = await bytesInit(init);
				else if (streamUploadUnsupported && init && isReadableStream(init.body))
					init = {
						...init,
						body: await materializeReadableStream(init.body),
					};
				let onAbort: (() => void) | undefined;
				if (signal && aborted !== null) {
					const id = aborted;
					if (signal.aborted) client.abortRequest(id);
					else {
						onAbort = () => client.abortRequest(id);
						signal.addEventListener('abort', onAbort, { once: true });
					}
				}
				// [input, init]
				// through a controlled realm (this one, or an ancestor when this
				// document is one no service worker controls)
				const routedUrl = routeXHR(new StompURL(url, client.url));
				let res: Response;
				try {
					res = await client.routedFetch(routedUrl, init);
				} catch (error) {
					if (
						!isReadableStreamUploadError(error) ||
						(!isRequest(init) && !isReadableStream(init?.body))
					)
						throw error;
					requestStreamsSupported = false;
					init = (await materializeRequestInit(init)) as RequestInit;
					res = await client.routedFetch(routedUrl, init);
				} finally {
					if (onAbort && signal) signal.removeEventListener('abort', onAbort);
				}
				// the response may have set cookies: document.cookie reads fresh,
				// here and, for the sites it set them for, in every document
				client.notifyResponse(jarChanges(res));

				// the page's URL for the routed one (unrouteURL reads the routed
				// prefix off the client, not this bundle's free `location`). In
				// offline.html, host.mjs constructs `new Response(...)` and defines
				// the routed URL as an own data property; read and remove it so
				// Response.prototype.url returns the unrouted page URL.
				let routedURL = Reflect.apply(nativeResponseURL, res, []) as string;
				if (!routedURL) {
					const ownURL = Reflect.getOwnPropertyDescriptor(res, 'url');
					if (ownURL && typeof ownURL.value === 'string') {
						routedURL = ownURL.value;
						Reflect.deleteProperty(res, 'url');
					}
				}
				const pageURL = unrouteURL(client, routedURL) ?? routedURL;
				responseURLs.set(res, pageURL);
				// an answer of the page's emulated service worker says its own
				// type and URL (a body it made is basic, whatever the URL)
				if (adoptTypeMark(res)) return res;

				// another origin's response, after any redirects, or one that
				// went through another origin (a redirect back is tainted too)
				const own = client.opaqueRequests ? 'null' : client.url.url.origin;
				let finalOrigin = 'null';
				const fastFinal = fastCanonicalOrigin(pageURL);
				if (fastFinal !== null) {
					finalOrigin = fastFinal;
				} else if (
					pageURL &&
					pageURL.indexOf(':') !== -1 &&
					pageURL !== 'about:blank'
				) {
					try {
						finalOrigin = new URL(pageURL).origin;
					} catch (error) {
						// no URL: as another origin's
					}
				}
				const type = Reflect.apply(nativeResponseType, res, []);
				const effectiveBasic =
					type === 'basic' || (type === 'default' && routedURL !== '');
				if (effectiveBasic && (finalOrigin !== own || url.origin !== own))
					responseTypes.set(res, mode === 'no-cors' ? 'opaque' : 'cors');
				// a no-cors chain from this origin through another and back (A
				// to B to A): its URLs are this origin's, the worker marks it
				else if (effectiveBasic && mode === 'no-cors' && opaqueMarked(res))
					responseTypes.set(res, 'opaque');
				// and a cors one through another origin and back is a cors
				// response, as natively (the worker marks every cors answer of
				// a chain that left the origin: CORS_MARKER)
				else if (effectiveBasic && hasMark(res, CORS_MARKER))
					responseTypes.set(res, 'cors');
				else if (type === 'default' && routedURL !== '')
					responseTypes.set(res, 'basic');

				return res;
			},
		);
	}
	/**
	 * Responses read as their recorded type: `type` itself, and for an
	 * opaque one everything else the browser hides (status 0, no status
	 * text, URL, headers or body, not redirected). A clone keeps its type
	 */
	hookResponses() {
		const types = responseTypes;
		const proxyModule = this.client.getModule(ProxyModule)!;
		const global = this.client.global;
		const proto = global.Response.prototype;
		const emptyHeaders = new LazyWeakMap<Response, Headers>();
		const shownHeaders = new LazyWeakMap<Response, Headers>();
		// the headers shown for an answer are immutable as its own are: a
		// change throws once its arguments are good (they are checked on a
		// throwaway, which throws as the browser does for bad ones)
		const fixed = new LazyWeakSet<Headers>();
		const headersProto = global.Headers.prototype;
		for (const name of ['append', 'set', 'delete'] as const)
			headersProto[name] = proxyModule.wrapFunction(
				headersProto[name],
				(target, that, args) => {
					if (!fixed.has(that as Headers))
						return Reflect.apply(target, that, args);
					Reflect.apply(target, new global.Headers(), args);
					throw new global.TypeError(
						`Failed to execute '${name}' on 'Headers': Headers are immutable`,
					);
				},
			) as never;
		const opaque: Record<string, (that: Response) => unknown> = {
			status: () => 0,
			ok: () => false,
			statusText: () => '',
			url: () => '',
			redirected: () => false,
			body: () => null,
			headers: (that) => {
				let headers = emptyHeaders.get(that);
				if (!headers) {
					headers = new global.Headers();
					fixed.add(headers);
					emptyHeaders.set(that, headers);
				}
				return headers;
			},
		};
		// one getter call for the type and every opaque member, which reads
		// which it is from the native getter it wraps
		const responseGetter = (
			target: Function,
			that: unknown,
			args: unknown[],
		) => {
			const name = memberName(target);
			const type = types.get(that as Response);
			if (type !== undefined) {
				if (name === 'type') return type;
				if (type === 'opaque') return opaque[name](that as Response);
			}
			// the proxy's mark of what a response is: never the page's
			if (name === 'headers' && marked.has(that as Response)) {
				let shown = shownHeaders.get(that as Response);
				if (!shown) {
					shown = new global.Headers();
					const real = Reflect.apply(target, that, args) as Headers;
					// a value's bytes, which reached the browser encoded again
					const bytes = sentBytes(
						Reflect.apply(nativeHeadersGet, real, ['server-timing']),
					);
					for (const [key, value] of entriesOf(real)) {
						if (key === RESPONSE_TYPE_HEADER) continue;
						if (key === 'server-timing') {
							const page = withoutProxyMetrics(value);
							if (page !== null) shown.append(key, page);
							continue;
						}
						let i = 0;
						while (i < bytes.length && bytes[i] !== key) i += 2;
						shown.append(key, i < bytes.length ? bytes[i + 1] : value);
					}
					fixed.add(shown);
					shownHeaders.set(that as Response, shown);
				}
				return shown;
			}
			return Reflect.apply(target, that, args);
		};
		for (const name of ['type', ...Object.keys(opaque)]) {
			const descriptor = Reflect.getOwnPropertyDescriptor(proto, name);
			if (!descriptor?.get) continue;
			Reflect.defineProperty(proto, name, {
				...descriptor,
				get: proxyModule.wrapFunction(descriptor.get, responseGetter),
			});
		}
		proto.clone = proxyModule.wrapFunction(
			proto.clone,
			(target, that, args) => {
				const copy = Reflect.apply(target, that, args) as Response;
				const type = types.get(that as Response);
				if (type !== undefined) types.set(copy, type);
				const url = responseURLs.get(that as Response);
				if (url !== undefined) responseURLs.set(copy, url);
				if (marked.has(that as Response)) marked.add(copy);
				return copy;
			},
		) as Response['clone'];
		// nothing of an opaque response's body reaches the page, however it
		// asks (its bytes are there when an emulated service worker hands an
		// opaque answer on, which an image may show)
		const emptyBody: Record<string, () => unknown> = {
			text: () => global.Promise.resolve(''),
			arrayBuffer: () => global.Promise.resolve(new global.ArrayBuffer(0)),
			bytes: () => global.Promise.resolve(new global.Uint8Array(0)),
			blob: () => global.Promise.resolve(new global.Blob([])),
			json: () => global.Promise.resolve().then(() => global.JSON.parse('')),
			formData: () =>
				global.Promise.reject(
					new global.TypeError(
						"Failed to execute 'formData' on 'Response': Failed to fetch",
					),
				),
		};
		// (a text stream is the browser's own of an empty body: a stream
		// that ends at once, as natively for an opaque response)
		const EmptyResponse = global.Response;
		const textStream = (proto as unknown as Record<string, unknown>).textStream;
		if (typeof textStream === 'function')
			emptyBody.textStream = () =>
				Reflect.apply(textStream, new EmptyResponse(), []);
		const bodyMethod = (target: Function, that: unknown, args: unknown[]) =>
			types.get(that as Response) === 'opaque'
				? emptyBody[target.name]()
				: Reflect.apply(target, that, args);
		for (const name of Object.keys(emptyBody)) {
			const native = (proto as unknown as Record<string, unknown>)[name];
			if (typeof native !== 'function') continue;
			(proto as unknown as Record<string, unknown>)[name] =
				proxyModule.wrapFunction(native as Function, bodyMethod);
		}
	}
}
