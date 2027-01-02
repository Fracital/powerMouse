import { CACHE_MARK } from '../memoryMark';
import { INTEGRITY_MARK } from '../sri';
import { RouteContext } from '../transport/messages';

const JSON_HEADERS = { 'content-type': 'application/json' };
const HTML_HEADERS = { 'content-type': 'text/html' };

const SAFE_JSON_RE = /[<>&\u2028\u2029]/g;

function escapeJsonChar(ch: string): string {
	switch (ch) {
		case '<':
			return '\\u003c';
		case '>':
			return '\\u003e';
		case '&':
			return '\\u0026';
		case '\u2028':
			return '\\u2028';
		default:
			return '\\u2029';
	}
}

function safeJson(value: unknown): string {
	const s = JSON.stringify(value);
	if (s === undefined) return 'undefined';
	if (
		s.indexOf('<') === -1 &&
		s.indexOf('>') === -1 &&
		s.indexOf('&') === -1 &&
		s.indexOf('\u2028') === -1 &&
		s.indexOf('\u2029') === -1
	)
		return s;
	return s.replace(SAFE_JSON_RE, escapeJsonChar);
}

export function json(status: number, data: unknown): Response {
	return new Response(JSON.stringify(data === undefined ? null : data), {
		status,
		headers: JSON_HEADERS,
	});
}

class HttpError extends Error {
	status: number;
	title: string;
	constructor(status: number, title: string, message?: string) {
		super(message || title);
		this.title = title || status.toString();
		this.status = status;
	}
}

class NotFound extends HttpError {
	constructor(message?: string) {
		super(404, 'Not Found', message);
	}
}

class InternalServerError extends HttpError {
	constructor(message?: string) {
		super(500, 'Internal Server Error', message);
	}
}

function isHttpError(err: unknown): err is HttpError {
	if (!(err instanceof Error)) return false;
	const status = (
		err as {
			[K in keyof HttpError]: HttpError[K] | unknown;
		}
	).status;
	return (
		typeof status === 'number' &&
		Number.isInteger(status) &&
		status >= 200 &&
		status <= 599
	);
}

type RouteHandler = (
	request: Request,
	url: string,
	context?: RouteContext,
) => Promise<Response> | Response;

type RouteEntry = [RegExp, RouteHandler];

const LITERAL_PREFIX = /^\^\\\/([A-Za-z0-9:_-]+)(?:\\\/|\$)/;

export default class Router {
	private directory: string;
	routes: Map<RegExp, RouteHandler>;
	#buckets = new Map<string, RouteEntry[]>();
	#fallback: RouteEntry[] = [];
	#indexedSize = -1;
	/** the host's page for a failed document (createServer sets it from the config) */
	errorPage?: (
		request: Request,
		status: number,
		message: string,
		context?: RouteContext,
	) => Promise<Response | null>;
	/** the script that has the built-in page report its navigation (errorReportScript; createServer sets it) */
	errorReport?: (request: Request, context?: RouteContext) => string;
	constructor(directory: string) {
		this.directory = directory;
		this.routes = new Map();
	}
	#rebuildIndex(): void {
		const buckets = new Map<string, RouteEntry[]>();
		const fallback: RouteEntry[] = [];
		const entries: [RouteEntry, string | null][] = [];
		const kinds = new Set<string>();

		for (const [regex, handler] of this.routes) {
			const entry: RouteEntry = [regex, handler];
			const match =
				regex.flags === '' ? LITERAL_PREFIX.exec(regex.source) : null;
			if (match) {
				const kind = match[1];
				entries.push([entry, kind]);
				kinds.add(kind);
			} else {
				entries.push([entry, null]);
				fallback.push(entry);
			}
		}

		for (const kind of kinds) {
			const list: RouteEntry[] = [];
			for (const [entry, prefix] of entries) {
				if (prefix === kind || prefix === null) list.push(entry);
			}
			buckets.set(kind, list);
		}

		this.#buckets = buckets;
		this.#fallback = fallback;
		this.#indexedSize = this.routes.size;
	}
	#lastKind = '';
	private resolveURL(fullURL: string): string {
		let pathname: string;
		const scheme = fullURL.indexOf('://');
		if (scheme !== -1) {
			const slash = fullURL.indexOf('/', scheme + 3);
			if (slash === -1) {
				pathname = '/';
			} else {
				const query = fullURL.indexOf('?', slash);
				const hash = fullURL.indexOf('#', slash);
				const end =
					query === -1
						? hash
						: hash === -1
							? query
							: query < hash
								? query
								: hash;
				pathname =
					end === -1 ? fullURL.slice(slash) : fullURL.slice(slash, end);
			}
		} else {
			pathname = new URL(fullURL).pathname;
		}
		const dirLen = this.directory.length;
		const pathLen = pathname.length;
		// a route's kind is matched without the integrity and the cache mark
		// it carries (src/sri.ts, src/memoryMark.ts)
		let kindEnd = dirLen;
		let semi = -1;
		while (kindEnd < pathLen) {
			const ch = pathname.charCodeAt(kindEnd);
			if (ch === 47) break;
			if (ch === 59 && semi === -1) semi = kindEnd;
			kindEnd++;
		}
		if (semi === -1) {
			this.#lastKind = pathname.slice(dirLen, kindEnd);
			return dirLen > 0 && pathname.charCodeAt(dirLen - 1) === 47
				? pathname.slice(dirLen - 1)
				: '/' + pathname.slice(dirLen);
		}
		if (semi + 2 < kindEnd) {
			const c1 = pathname.charCodeAt(semi + 1);
			const c2 = pathname.charCodeAt(semi + 2);
			if (c1 === 109 && c2 === 61) {
				const baseKind = pathname.slice(dirLen, semi);
				this.#lastKind = baseKind;
				return '/' + baseKind + pathname.slice(kindEnd);
			}
		}
		let baseEnd = kindEnd;
		const sriAt = pathname.indexOf(INTEGRITY_MARK, semi);
		if (sriAt !== -1 && sriAt < baseEnd) baseEnd = sriAt;
		const cacheAt = pathname.indexOf(CACHE_MARK, semi);
		if (cacheAt !== -1 && cacheAt < baseEnd) baseEnd = cacheAt;
		const baseKind = pathname.slice(dirLen, baseEnd);
		this.#lastKind = baseKind;
		if (baseEnd === kindEnd) {
			return dirLen > 0 && pathname.charCodeAt(dirLen - 1) === 47
				? pathname.slice(dirLen - 1)
				: '/' + pathname.slice(dirLen);
		}
		return '/' + baseKind + pathname.slice(kindEnd);
	}
	match(fullURL: string): {
		url: string;
		handler: RouteHandler;
	} | null {
		if (this.routes.size !== this.#indexedSize) this.#rebuildIndex();
		const url = this.resolveURL(fullURL);
		const candidates = this.#buckets.get(this.#lastKind) ?? this.#fallback;
		for (let i = 0; i < candidates.length; i++) {
			const entry = candidates[i];
			if (entry[0].test(url)) return { url, handler: entry[1] };
		}
		return null;
	}
	willRoute(fullURL: string): boolean {
		if (this.routes.size !== this.#indexedSize) this.#rebuildIndex();
		const url = this.resolveURL(fullURL);
		const candidates = this.#buckets.get(this.#lastKind) ?? this.#fallback;
		for (let i = 0; i < candidates.length; i++) {
			if (candidates[i][0].test(url)) return true;
		}
		return false;
	}
	async tryRoute(request: Request, context?: RouteContext): Promise<Response> {
		const matched = this.match(request.url);
		if (matched) return matched.handler(request, matched.url, context);

		throw new NotFound(`${request.url} shouldn't have been routed`);
	}
	async route(
		request: Request,
		context?: RouteContext,
		matched?: {
			url: string;
			handler: RouteHandler;
		},
	): Promise<Response> {
		try {
			return await (matched
				? matched.handler(request, matched.url, context)
				: this.tryRoute(request, context));
		} catch (err) {
			// the transport could not reach the site for a subresource, or the
			// site answered with a head the transport cannot read (the rewriter
			// reported it and marked it): to the page that is a network error,
			// as the browser's own failed connection is (fetch rejects, an XHR
			// fires error), not a response the proxy made up. The patched epoxy
			// reads the malformed header lines Chrome reads (deploy/epoxy); what
			// it still refuses (a NUL in the head) Chrome refuses too
			if (
				err instanceof Error &&
				(err as { stompReported?: boolean }).stompReported
			)
				return Response.error();

			console.error(`At ${request.method} ${request.url}`);
			console.error(err);

			let httpError: HttpError;
			let id: string | undefined;

			if (isHttpError(err)) {
				httpError = err;
			} else {
				if (err instanceof Error) {
					httpError = new InternalServerError(err.toString());
					console.error(err.stack);
					id = err.name;
				} else {
					httpError = new InternalServerError(String(err));
					id = 'UNKNOWN';
				}
			}

			if (
				request.destination === 'document' ||
				request.destination === 'iframe' ||
				request.destination === 'frame'
			) {
				let host: Response | null | undefined;
				try {
					host = await this.errorPage?.(
						request,
						httpError.status,
						httpError.message,
						context,
					);
				} catch {
					// fall back to built-in error page
				}
				if (host) return host;
				let report = '';
				try {
					report = this.errorReport?.(request, context) ?? '';
				} catch {
					// omit error report script on failure
				}
				return new Response(
					`<!DOCTYPE HTML>
<html>
<head>
<meta charset='utf-8' />
${report}
<title>Error</title>
<style>
:root{color-scheme:light dark}
html,body{margin:0;padding:0;min-height:100vh;background:#14161a;color:#e8eaed;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.5}
@media (prefers-color-scheme:light){html,body{background:#f8f9fa;color:#202124}hr{border-color:#dadce0}pre{background:#eef1f4;color:#202124}}
body{padding:32px 24px;max-width:860px;margin:0 auto;box-sizing:border-box}
h1{font-size:1.5em;font-weight:600;margin:0 0 12px}
hr{border:0;border-top:1px solid #30343b;margin:16px 0}
pre{background:#1d2026;color:#d6dae0;padding:12px 14px;border-radius:6px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:12px}
</style>
</head>
<body>
<h1>An error occurred. (${httpError.status})</h1>
<hr />
<p>Code: <span id='errname'></span></p>
<p>ID: <span id='errid'></span></p>
<p>Message: <span id='errmessage'></span></p>
<p>Stack trace:</p>
<pre id='errstack'></pre>
<script>
const name = ${safeJson(httpError.name)};
const stack = ${safeJson(httpError.stack)};
const message = ${safeJson(httpError.message)};
const id = ${safeJson(id)};

errname.textContent = name;
errmessage.textContent = message;
errstack.textContent = stack;
errid.textContent = id;

const error = new Error(message);
error.name = name;
error.stack = stack;
console.error(error);
</script>
</body>
</html>`,
					{
						status: httpError.status,
						headers: HTML_HEADERS,
					},
				);
			} else {
				return json(httpError.status, {
					message: httpError.message,
					status: httpError.status,
				});
			}
		}
	}
}

export function jsonAPI(callback: (...args: any[]) => any) {
	return async (request: Request): Promise<Response> => {
		let args: unknown;
		try {
			args = await request.json();
		} catch {
			return json(400, 'Invalid JSON body.');
		}
		if (!Array.isArray(args)) {
			return json(400, 'Expected a JSON array of arguments.');
		}
		try {
			return json(200, await callback(...args));
		} catch (error) {
			return json(500, String(error));
		}
	};
}
