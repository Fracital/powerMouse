import { decodeBase64, encodeBase64 } from '../base64';
import type GenericCodec from '../Codecs';
import {
	encodeCookie,
	encodedJsonLengthPrefix,
	splitAnswer,
	SYNC_CHUNK,
} from '../encodeCookie';
import { ProcessData, ProcessResult, SyncBody } from '../sync';
import { SYNC_ANSWER_HEADER } from '../syncAsk';
import { RouteContext } from '../transport/messages';
import Router from './Router';

const ANSWER_INIT: ResponseInit = { headers: { [SYNC_ANSWER_HEADER]: '1' } };
const BAD_REQUEST_INIT: ResponseInit = { status: 400 };
const NOT_FOUND_INIT: ResponseInit = { status: 404 };
const NO_CONTENT_INIT: ResponseInit = { status: 204 };
const SYNC_PART_ROUTE = /^\/syncPart$/;
const GXHR_ROUTE = /\/gxhr/;
const XHR_ROUTE = /\/xhr/;
const ignore = () => {};

// a body that is valid UTF-8 travels as its text (no bigger than the bytes in
// the cookies for most pages), anything else in base64: a font, an image, a
// Latin-1 text the page decodes with its own charset. ignoreBOM keeps a byte
// order mark in the text, so encoding it back gives the same bytes
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function encodeBody(bytes: Uint8Array): SyncBody {
	try {
		return { text: utf8.decode(bytes) };
	} catch (error) {
		return { base64: encodeBase64(bytes) };
	}
}

/**
 * The most cookies one answer is set in. Chrome keeps at most 180 cookies of
 * a site and drops the least recently used past that, so an answer in more
 * never arrived whole: the page spun to its limit for it while the cookies
 * set for it pushed every other answer, and the proxy origin's own cookies,
 * out of the jar (an ad quality script of 735 KB written into ad frames on
 * washingtonpost.com, 5 s a frame, and the script never ran). A body that
 * would take more is kept here and read in parts (`syncPart`), each well
 * under the limit with room for other answers in flight.
 */
const ANSWER_COOKIES = 72;
/** what one part may cost in its answer's cookies, its wrapping aside */
const PART_COST = (ANSWER_COOKIES - 2) * SYNC_CHUNK;
/** how long a body waits for the page to read its parts */
const KEEP_MS = 30e3;
const MAX_KEPT = 64;
const MAX_ANSWERS = 256;
const kept = new Map<string, string>();
const keptTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * The answers of the last half minute, by request id, as the cookies they
 * were set in, for a page that asks for its answer with a synchronous
 * XMLHttpRequest (`?a=<id>`, src/inject/dom/syncAnswer.ts). While a page
 * spins on document.cookie, Firefox shows it no cookie set after the spin
 * began, and holds the worker's clients.get of its window, and so every
 * route that reads its client, until the spin ends: every answer reached
 * the page only once it had given up. A synchronous request of the page's
 * own Firefox lets the worker answer, and runs the rest meanwhile
 * (measured in Firefox 160; Chrome 157 and WebKitGTK 2.52.4 send a page's
 * synchronous request past its worker, to the network).
 */
const answers = new Map<string, [string, string][]>();
const answerTimers = new Map<string, ReturnType<typeof setTimeout>>();

function deleteExpiring<T>(
	map: Map<string, T>,
	timers: Map<string, ReturnType<typeof setTimeout>>,
	key: string,
): void {
	const timer = timers.get(key);
	if (timer !== undefined) {
		clearTimeout(timer);
		timers.delete(key);
	}
	map.delete(key);
}

function putExpiring<T>(
	map: Map<string, T>,
	timers: Map<string, ReturnType<typeof setTimeout>>,
	key: string,
	value: T,
	limit: number,
): void {
	deleteExpiring(map, timers, key);
	if (map.size >= limit) {
		let drop = Math.max(1, limit >> 3);
		for (const oldest of map.keys()) {
			const timer = timers.get(oldest);
			if (timer !== undefined) {
				clearTimeout(timer);
				timers.delete(oldest);
			}
			map.delete(oldest);
			if (--drop === 0) break;
		}
	}
	map.set(key, value);
	timers.set(
		key,
		setTimeout(() => {
			map.delete(key);
			timers.delete(key);
		}, KEEP_MS),
	);
}
/** a page's ask for an answer that is not made yet, by request id */
const askers = new Map<string, Set<() => void>>();
/**
 * Whether a page's synchronous request reaches this worker: true once an
 * ask came, false once a page said its question went past (`?n`; the
 * question is a HEAD the worker answers itself, serviceWorker.ts
 * syncProbe), undefined until either (Config syncAnswers, which the
 * documents are served with)
 */
let reached: boolean | undefined;
/** what is known of the browser's synchronous requests (reached) */
export const syncAnswers = (): boolean | undefined => reached;

/**
 * The answer to `?a=<id>&w=<ms>`, as the string its cookies would read in
 * document.cookie, once it is made (empty when it is not made in `ms`)
 */
async function askedAnswer(id: string, wait: number): Promise<Response> {
	if (!answers.has(id) && wait > 0)
		await new Promise<void>((resolve) => {
			let set = askers.get(id);
			if (!set) askers.set(id, (set = new Set()));
			let settled = false;
			const wake = () => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				set.delete(wake);
				if (!set.size && askers.get(id) === set) askers.delete(id);
				resolve();
			};
			const timer = setTimeout(wake, wait);
			set.add(wake);
		});
	const answer = answers.get(id);
	let text: string;
	if (!answer || !answer.length) {
		text = '';
	} else if (answer.length === 1) {
		text = `${answer[0][0]}=${answer[0][1]}`;
	} else {
		text = `${answer[0][0]}=${answer[0][1]}`;
		for (let i = 1; i < answer.length; i++) {
			const entry = answer[i];
			text += `; ${entry[0]}=${entry[1]}`;
		}
	}
	return new Response(text, ANSWER_INIT);
}

const maxRedirects = 20;

function headersToObject(headers: Headers): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	for (const [k, v] of headers) out[k] = v;
	return out;
}

function parseXhrQuery(
	rawUrl: string,
): [string | null, string | null, boolean, string | null] {
	const q = rawUrl.indexOf('?');
	if (q === -1) return [null, null, false, null];
	const hash = rawUrl.indexOf('#', q);
	const qs = hash === -1 ? rawUrl.slice(q + 1) : rawUrl.slice(q + 1, hash);
	if (!qs) return [null, null, false, null];
	if (qs.includes('%') || qs.includes('+')) {
		const query = new URLSearchParams(qs);
		return [query.get('a'), query.get('w'), query.has('n'), query.get('r')];
	}
	let a: string | null = null;
	let w: string | null = null;
	let n = false;
	let r: string | null = null;
	let start = 0;
	while (start <= qs.length) {
		let amp = qs.indexOf('&', start);
		if (amp === -1) amp = qs.length;
		const eq = qs.indexOf('=', start);
		if (eq === -1 || eq > amp) {
			if (qs.slice(start, amp) === 'n') n = true;
		} else {
			const k = qs.slice(start, eq);
			if (k === 'a' && a === null) a = qs.slice(eq + 1, amp);
			else if (k === 'w' && w === null) w = qs.slice(eq + 1, amp);
			else if (k === 'r' && r === null) r = qs.slice(eq + 1, amp);
			else if (k === 'n') n = true;
		}
		if (amp === qs.length) break;
		start = amp + 1;
	}
	return [a, w, n, r];
}

async function process(
	router: Router,
	data: ProcessData,
	context?: RouteContext,
): Promise<ProcessResult> {
	const init: RequestInit = <RequestInit>{ ...data.init };

	if (data.body !== undefined) {
		init.body = data.body;
	} else if (data.bodyBase64 !== undefined) {
		init.body = decodeBase64(data.bodyBase64);
	}

	let redirects = maxRedirects;

	try {
		let url: string = data.url;

		while (redirects--) {
			const request = new Request(url, init);

			if (!router.willRoute(url)) {
				throw new Error('Not found');
			}

			// as the page's own request: the policy between the real origins
			// is judged by the document that made it (the beacon's client)
			const response = await router.route(request, context);
			// a network error (the connection failed): the page's synchronous
			// request throws, as it does natively
			if (response.type === 'error') throw new Error('network error');

			const { status } = response;
			if (
				status === 301 ||
				status === 302 ||
				status === 303 ||
				status === 307 ||
				status === 308
			) {
				const loc = response.headers.get('location');
				if (loc !== null) {
					void response.body?.cancel().catch(ignore);
					const rawMethod = init.method ?? 'GET';
					const method =
						rawMethod === 'GET' ||
						rawMethod === 'POST' ||
						rawMethod === 'HEAD' ||
						rawMethod === 'PUT' ||
						rawMethod === 'OPTIONS'
							? rawMethod
							: rawMethod.toUpperCase();
					if (
						(status === 303 && method !== 'GET' && method !== 'HEAD') ||
						((status === 301 || status === 302) && method === 'POST')
					) {
						init.method = 'GET';
						delete init.body;
						if (init.headers) {
							const nextHeaders = new Headers(init.headers);
							nextHeaders.delete('content-length');
							nextHeaders.delete('content-type');
							nextHeaders.delete('content-encoding');
							nextHeaders.delete('content-language');
							nextHeaders.delete('content-location');
							init.headers = headersToObject(nextHeaders);
						}
					}
					url = new URL(loc, url).toString();
					continue;
				}
			}

			return {
				...encodeBody(new Uint8Array(await response.arrayBuffer())),
				init: {
					status: response.status,
					statusText: response.statusText,
					headers: headersToObject(response.headers),
				},
				url: url.toString(),
			};
		}

		throw new Error('too many redirects');
	} catch (error) {
		return {
			error: {
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}
}

export function registerXhr(
	router: Router,
	codec: GenericCodec,
	/** what an earlier worker learned (reached), and how to keep it */
	known?: boolean,
	remember?: (reached: boolean) => void,
) {
	reached ??= known;
	const learn = (value: boolean) => {
		if (reached === value || reached === true) return;
		reached = value;
		remember?.(value);
	};
	// a part of a body kept for a page (see ANSWER_COOKIES), from `at`: as
	// much as one answer carries, never a surrogate pair split (a part
	// travels as UTF-8)
	router.routes.set(SYNC_PART_ROUTE, async (request) => {
		let payload: unknown;
		try {
			payload = await request.json();
		} catch {
			return new Response(null, BAD_REQUEST_INIT);
		}
		if (!Array.isArray(payload) || payload.length < 2)
			return new Response(null, BAD_REQUEST_INIT);
		const [key, at] = payload as [string, number];
		const body = kept.get(key);
		if (
			body === undefined ||
			!Number.isInteger(at) ||
			at < 0 ||
			at >= body.length
		)
			return new Response(null, NOT_FOUND_INIT);
		let end = encodedJsonLengthPrefix(body, at, PART_COST);
		if (end <= at) end = at + 1;
		const slice = body.slice(at, end);
		if (end === body.length) deleteExpiring(kept, keptTimers, key);
		return new Response(slice);
	});

	router.routes.set(GXHR_ROUTE, async (request, _url, context) => {
		return new Response(
			JSON.stringify(await process(router, await request.json(), context)),
		);
	});

	router.routes.set(XHR_ROUTE, async (request, _url, context) => {
		const [asked, waitRaw, hasN, inURL] = parseXhrQuery(request.url);
		// a page asks for the answer to a request it sent (answers)
		if (asked !== null) {
			learn(true);
			const wait = Number(waitRaw);
			return askedAnswer(asked, wait > 0 ? Math.min(wait, KEEP_MS) : 0);
		}
		// a page's ask went past this worker, to the network
		if (hasN) {
			learn(false);
			return new Response(null, NO_CONTENT_INIT);
		}
		// the request rides in the beacon's URL, which takes none of the
		// page's beacon quota, unless it is too long for one; sealed with the
		// codec, as a route is (a seal it cannot open is no request)
		let parsedBody: { id: string; data: ProcessData };
		try {
			parsedBody =
				inURL === null
					? ((await request.json()) as { id: string; data: ProcessData })
					: (JSON.parse(codec.decode(inURL)) as {
							id: string;
							data: ProcessData;
						});
		} catch {
			return new Response(null, BAD_REQUEST_INIT);
		}
		if (!parsedBody || typeof parsedBody.id !== 'string' || !parsedBody.data) {
			return new Response(null, BAD_REQUEST_INIT);
		}
		const { id, data } = parsedBody;

		const response = await process(router, data, context);
		// counted from the answer, not from the request: an answer that took
		// longer than this to come was set already expired, and the page spun
		// to its limit waiting for it
		const expires = Date.now() + 3e3;

		// the answer is read with document.cookie from a proxied frame, which in
		// origin-isolation mode is a cross-site embed: the CookieStore default
		// (Strict) is invisible there and every bridge call would time out
		const rawResp: unknown = response;
		let serialized: string;
		if (rawResp === null) {
			serialized = 'null';
		} else if (rawResp === true) {
			serialized = 'true';
		} else if (rawResp === false) {
			serialized = 'false';
		} else if (typeof rawResp === 'string') {
			let plain = true;
			for (let i = 0; i < rawResp.length; i++) {
				const c = rawResp.charCodeAt(i);
				if (c < 32 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
					plain = false;
					break;
				}
			}
			serialized = plain ? `"${rawResp}"` : JSON.stringify(rawResp);
		} else {
			serialized = JSON.stringify(response);
		}
		let answer = splitAnswer(id, encodeCookie(serialized));
		if (
			answer.length > ANSWER_COOKIES &&
			response !== null &&
			typeof response === 'object' &&
			'init' in response
		) {
			const { text, base64, ...head } = response;
			const body = (text ?? base64)!;
			putExpiring(kept, keptTimers, id, body, MAX_KEPT);
			answer = splitAnswer(
				id,
				encodeCookie(
					JSON.stringify({
						...head,
						more: { key: id, length: body.length, base64: text === undefined },
					}),
				),
			);
		}
		if (reached !== false) {
			putExpiring(answers, answerTimers, id, answer, MAX_ANSWERS);
		}
		// a page that waits in an ask takes it there, and needs no cookies
		const waiting = askers.get(id);
		if (waiting) {
			askers.delete(id);
			if (waiting.size) {
				for (const wake of waiting) wake();
				return new Response();
			}
		}
		if (answer.length === 1) {
			await cookieStore.set({
				name: answer[0][0],
				value: answer[0][1],
				expires,
				path: '/',
				sameSite: 'none',
			});
		} else {
			const writes = new Array<Promise<void>>(answer.length);
			for (let i = 0; i < answer.length; i++) {
				const entry = answer[i];
				writes[i] = cookieStore.set({
					name: entry[0],
					value: entry[1],
					expires,
					path: '/',
					sameSite: 'none',
				});
			}
			await Promise.all(writes);
		}

		return new Response();
	});
}
