/**
 * A search engine's completions for what was typed into the host's own
 * address bar (`controller.suggest()`), asked through the controller's
 * transport: the relay has no CORS, so a host needs no endpoint of its own.
 * The request is the host's, as Chrome's omnibox asks from its own process:
 * no page's cookies, partition, referrer or origin, and the fields Chrome
 * sends for a request of the browser's (src/server/passkeys.ts wellKnown,
 * measured on 152 and 156). It carries no cookies at all: a person's
 * engine account stays out of what they type before they search.
 */
import type {
	ProxyTransport,
	RawHeaders,
} from '@mercuryworkshop/proxy-transports';
import { acceptLanguage } from '../acceptLanguage';
import { searchEngine } from '../bootstrapper/searchEngines';
import RemoteTransport from '../transport/RemoteTransport';
import { fitHeaders } from '../transport/serveTransport';

export interface SuggestOptions {
	/**
	 * The engine: an id of SEARCH_ENGINES (`'google'`, `'duckduckgo'`,
	 * `'bing'`, `'brave'`, `'startpage'`) or a SearchBuilder template of
	 * one. Google when neither this nor `endpoint` is given.
	 */
	engine?: string;
	/** an OpenSearch suggest endpoint of another engine, `%s` the query; wins over `engine` */
	endpoint?: string;
	/** at most this many completions (8, the most Chrome shows) */
	limit?: number;
	/** rejects the call with the signal's reason; a late answer is dropped */
	signal?: AbortSignal;
}

/** the longest query sent; Chrome's omnibox sends none past this either */
const MAX_QUERY = 200;
/** an answer past this is no list of completions */
const MAX_BYTES = 256 * 1024;
const REDIRECTS = 3;
const WS_RE = /\s+/g;
const CHARSET_RE = /charset=["']?([\w-]+)/i;
const ONCE = { once: true } as const;
const NO_OPTIONS: SuggestOptions = {};
const ignore = () => {};

function cancelBody(body: unknown): void {
	if (body && typeof (body as ReadableStream).cancel === 'function')
		void (body as ReadableStream).cancel().catch(ignore);
}

let utf8Decoder: TextDecoder | undefined;
const utf8 = () => (utf8Decoder ??= new TextDecoder());

const isRedirect = (status: number) =>
	status === 301 ||
	status === 302 ||
	status === 303 ||
	status === 307 ||
	status === 308;

function headerOf(headers: RawHeaders, lowerName: string): string | undefined {
	if (!Array.isArray(headers)) return undefined;
	for (let i = 0; i < headers.length; i++) {
		const key = headers[i][0];
		if (
			key.length === lowerName.length &&
			(key === lowerName || key.toLowerCase() === lowerName)
		)
			return headers[i][1];
	}
	return undefined;
}

const web = (url: URL) => url.protocol === 'https:' || url.protocol === 'http:';

function collapseWs(s: string): string {
	const len = s.length;
	let start = 0;
	while (start < len) {
		const c = s.charCodeAt(start);
		if (c > 127) return s.replace(WS_RE, ' ').trim();
		if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12)
			break;
		start++;
	}
	let end = len;
	while (end > start) {
		const c = s.charCodeAt(end - 1);
		if (c > 127) return s.replace(WS_RE, ' ').trim();
		if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 11 && c !== 12)
			break;
		end--;
	}
	let out = '';
	let last = 0;
	let i = start;
	while (i < end) {
		const c = s.charCodeAt(i);
		if (c > 127) return s.replace(WS_RE, ' ').trim();
		if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) {
			let j = i + 1;
			while (j < end) {
				const d = s.charCodeAt(j);
				if (d > 127) return s.replace(WS_RE, ' ').trim();
				if (d !== 32 && d !== 9 && d !== 10 && d !== 13 && d !== 11 && d !== 12)
					break;
				j++;
			}
			if (c !== 32 || j > i + 1) {
				out += (last === 0 ? s.slice(start, i) : s.slice(last, i)) + ' ';
				last = j;
			}
			i = j;
		} else {
			i++;
		}
	}
	if (last === 0) return start === 0 && end === len ? s : s.slice(start, end);
	return out + s.slice(last, end);
}

const fold = (text: string) => collapseWs(text.normalize('NFKC').toLowerCase());

/**
 * The completions in an OpenSearch answer (`[query, [completion, ...]]`,
 * DuckDuckGo's `[{ phrase }]` too), trimmed and once each, without the
 * query itself; [] for anything else.
 */
export function parseSuggestions(
	json: unknown,
	query: string,
	limit = 8,
): string[] {
	if (!Array.isArray(json) || limit <= 0) return [];
	let items: unknown[] | null;
	if (Array.isArray(json[1])) {
		items = json[1] as unknown[];
	} else {
		let allPhrases = true;
		for (let i = 0; i < json.length; i++) {
			const entry = json[i];
			if (
				entry === null ||
				typeof entry !== 'object' ||
				typeof (entry as { phrase?: unknown }).phrase !== 'string'
			) {
				allPhrases = false;
				break;
			}
		}
		items = allPhrases ? (json as unknown[]) : null;
	}
	if (!items) return [];
	const typed = fold(query);
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of items) {
		const text =
			typeof item === 'string'
				? item
				: typeof (item as { phrase?: unknown })?.phrase === 'string'
					? (item as { phrase: string }).phrase
					: '';
		const trimmed = collapseWs(text);
		if (!trimmed) continue;
		const key = fold(trimmed);
		if (key === typed || seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
		if (out.length >= limit) break;
	}
	return out;
}

/** the endpoint a call asks, its `%s` filled */
export function suggestUrl(text: string, options: SuggestOptions): URL {
	const template =
		options.endpoint ?? searchEngine(options.engine ?? 'google')?.suggest;
	const url =
		template?.includes('%s') &&
		URL.parse(template.replace('%s', encodeURIComponent(text)));
	if (!url || !web(url))
		throw new TypeError(
			'Stomp: suggest() takes an engine of SEARCH_ENGINES, or an http(s) endpoint with %s for the query',
		);
	return url;
}

/** the answer's body as text, in the charset it names */
async function bodyText(
	body: unknown,
	headers: RawHeaders,
	signal?: AbortSignal,
): Promise<string | null> {
	if (signal?.aborted) {
		cancelBody(body);
		return null;
	}
	if (body === null || body === undefined) return '';
	if (typeof body === 'string') return body.length > MAX_BYTES ? null : body;
	let bytes: ArrayBuffer | ArrayBufferView;
	if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
		if (body.byteLength > MAX_BYTES) return null;
		bytes = body;
	} else if (body instanceof Blob) {
		if (body.size > MAX_BYTES) return null;
		const buf = await body.arrayBuffer();
		if (signal?.aborted || buf.byteLength > MAX_BYTES) return null;
		bytes = buf;
	} else if (
		typeof (body as ReadableStream<Uint8Array | ArrayBufferView | ArrayBuffer>)
			.getReader === 'function'
	) {
		const reader = (
			body as ReadableStream<Uint8Array | ArrayBufferView | ArrayBuffer>
		).getReader();
		const onAbort = () => {
			void reader.cancel().catch(ignore);
		};
		signal?.addEventListener('abort', onAbort, ONCE);
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				if (signal?.aborted) {
					void reader.cancel().catch(ignore);
					return null;
				}
				const { done, value } = await reader.read();
				if (signal?.aborted) {
					void reader.cancel().catch(ignore);
					return null;
				}
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				const chunk =
					value instanceof Uint8Array
						? value
						: ArrayBuffer.isView(value)
							? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
							: new Uint8Array(value);
				total += chunk.byteLength;
				if (total > MAX_BYTES) {
					void reader.cancel().catch(ignore);
					return null;
				}
				chunks.push(chunk);
			}
		} catch (err) {
			void reader.cancel().catch(ignore);
			throw err;
		} finally {
			signal?.removeEventListener('abort', onAbort);
			reader.releaseLock();
		}
		if (chunks.length === 0) return '';
		if (chunks.length === 1) {
			bytes = chunks[0];
		} else {
			const joined = new Uint8Array(total);
			let offset = 0;
			for (let i = 0; i < chunks.length; i++) {
				joined.set(chunks[i], offset);
				offset += chunks[i].byteLength;
			}
			bytes = joined;
		}
	} else {
		const buf = await new Response(body as BodyInit).arrayBuffer();
		if (signal?.aborted || buf.byteLength > MAX_BYTES) return null;
		bytes = buf;
	}
	const type = headerOf(headers, 'content-type') ?? '';
	const charsetMatch = type.indexOf(';') === -1 ? null : CHARSET_RE.exec(type);
	const charset = charsetMatch?.[1]?.toLowerCase() ?? 'utf-8';
	let decoder: TextDecoder;
	if (charset === 'utf-8' || charset === 'utf8') {
		decoder = utf8();
	} else {
		try {
			decoder = new TextDecoder(charset);
		} catch {
			decoder = utf8();
		}
	}
	return decoder.decode(bytes);
}

/** what `signal` aborting does to `promise`: it rejects with the reason at once */
export function untilAborted<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) {
		promise.catch(ignore);
		return Promise.reject(signal.reason);
	}
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener('abort', abort, ONCE);
		promise
			.then(resolve, reject)
			.finally(() => signal.removeEventListener('abort', abort));
	});
}

/**
 * The engine's completions for `text`, through `transport`. Resolves to []
 * for an empty query or an answer that is no list of completions; rejects
 * when the request fails, the engine answers an error status, or `signal`
 * aborts.
 */
export function suggestThrough(
	transport: ProxyTransport,
	text: string,
	options: SuggestOptions = NO_OPTIONS,
	userAgent?: string,
): Promise<string[]> {
	const query = collapseWs(String(text)).slice(0, MAX_QUERY);
	if (!query) return Promise.resolve([]);
	let url = suggestUrl(query, options);
	if (options.signal?.aborted) return Promise.reject(options.signal.reason);
	const languages = acceptLanguage(navigator.languages);
	const fields: RawHeaders = [
		['Sec-Fetch-Site', 'none'],
		['Sec-Fetch-Mode', 'no-cors'],
		['Sec-Fetch-Dest', 'empty'],
		['User-Agent', userAgent ?? navigator.userAgent],
		// (src/server/headerOrder.ts CHROME_ACCEPT_ENCODING; a transport that
		// decodes less sends what it decodes, fitHeaders)
		['Accept-Encoding', 'gzip, deflate, br, zstd'],
	];
	if (languages) fields.push(['Accept-Language', languages]);
	// a transport of this page is called as it is: the one served from the
	// transport worker fits the fields there (serveTransport)
	const sent =
		transport instanceof RemoteTransport
			? fields
			: fitHeaders(transport, fields);
	const ask = async (): Promise<string[]> => {
		for (let hop = 0; ; hop++) {
			const response = await transport.request(
				url,
				'GET',
				null,
				sent,
				options.signal,
			);
			if (options.signal?.aborted) {
				cancelBody(response.body);
				return [];
			}
			if (isRedirect(response.status)) {
				const location = headerOf(response.headers, 'location');
				const next = location && hop < REDIRECTS && URL.parse(location, url);
				if (next && web(next)) {
					cancelBody(response.body);
					url = next;
					continue;
				}
			}
			if (response.status < 200 || response.status > 299) {
				cancelBody(response.body);
				throw new Error(
					`Stomp: the suggest endpoint answered ${response.status}`,
				);
			}
			const contentLength = Number(
				headerOf(response.headers, 'content-length'),
			);
			if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
				cancelBody(response.body);
				return [];
			}
			const body = await bodyText(
				response.body,
				response.headers,
				options.signal,
			);
			if (body === null) return [];
			let json: unknown;
			try {
				// Google's answer may open with an XSSI guard
				const nl = body.startsWith(")]}'") ? body.indexOf('\n') : -2;
				json = JSON.parse(
					nl === -2 ? body : nl === -1 ? '' : body.slice(nl + 1),
				);
			} catch {
				return [];
			}
			return parseSuggestions(json, query, options.limit);
		}
	};
	return untilAborted(ask(), options.signal);
}
