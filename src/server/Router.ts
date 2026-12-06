import { splitCacheMark } from '../memoryMark';
import { splitIntegrityMark } from '../sri';
import { RouteContext } from '../transport/messages';

export function json(status: number, data: unknown): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			'content-type': 'application/json',
		},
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
	return (
		typeof (
			err as {
				[K in keyof HttpError]: HttpError[K] | unknown;
			}
		).status === 'number'
	);
}

export default class Router {
	private directory: string;
	routes: Map<
		RegExp,
		(
			request: Request,
			url: string,
			context?: RouteContext,
		) => Promise<Response> | Response
	>;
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
	private resolveURL(fullURL: string): string {
		const path = new URL(fullURL).pathname.slice(this.directory.length);
		// a route's kind is matched without the integrity and the cache mark
		// it carries (src/sri.ts, src/memoryMark.ts)
		const slash = path.indexOf('/');
		const kind = slash === -1 ? path : path.slice(0, slash);
		return (
			'/' +
			splitCacheMark(splitIntegrityMark(kind)[0])[0] +
			path.slice(kind.length)
		);
	}
	match(fullURL: string): {
		url: string;
		handler: (
			request: Request,
			path: string,
			context?: RouteContext,
		) => Promise<Response> | Response;
	} | null {
		const url = this.resolveURL(fullURL);
		for (const [regex, handler] of this.routes) {
			if (regex.test(url)) return { url, handler };
		}
		return null;
	}
	willRoute(fullURL: string): boolean {
		return this.match(fullURL) !== null;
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
			handler: (
				request: Request,
				path: string,
				context?: RouteContext,
			) => Promise<Response> | Response;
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
				const host = await this.errorPage?.(
					request,
					httpError.status,
					httpError.message,
					context,
				);
				if (host) return host;
				return new Response(
					`<!DOCTYPE HTML>
<html>
<head>
<meta charset='utf-8' />
${this.errorReport?.(request, context) ?? ''}
<title>Error</title>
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
const name = ${JSON.stringify(httpError.name)};
const stack = ${JSON.stringify(httpError.stack)};
const message = ${JSON.stringify(httpError.message)};
const id = ${JSON.stringify(id)};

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
						headers: {
							'content-type': 'text/html',
						},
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
		try {
			const result = await callback(...(await request.json()));
			return json(200, result === undefined ? null : result);
		} catch (error) {
			return json(500, String(error));
		}
	};
}
