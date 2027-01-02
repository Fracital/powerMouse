import { decodeBase64, encodeBase64 } from '../../../base64';
import { decodeCookie, joinAnswer } from '../../../encodeCookie';
import { setSourceLoader } from '../../../functionSource';
import { queueXHR } from '../../../routeURL';
import { urlLike } from '../../../StompURL';
import { ProcessData, SerializableRequestInit, SyncBody } from '../../../sync';
import { headersRecord } from '../../../syncHeaders';
import { SW_KICK, SYNC_KICK_MS } from '../../../transport/messages';
import Module from '../../Module';
import ResourceTimingModule from '../../modules/ResourceTiming';
import { withStack } from '../../nativeErrors';
import DocumentClient from '../Client';
import { deferred, partAtHand } from '../deferred';

// wall-clock limits: the service worker is single threaded, so even a
// loopback route (cookies, storage) waits while it rewrites a multi-megabyte
// script, which takes seconds for YouTube's main bundle
const TIMEOUT = 30e3;
const LOOPBACK_TIMEOUT = 10e3;
/** how long a page's read of a timing entry waits for the worker's note of it */
const KEPT_LOADS_LIMIT = 1e3;

// a byte order mark stays: a body read in parts may start one with it
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();
const EXPIRED_COOKIE = new Date(0).toUTCString();

/** Chrome's beacon quota: bytes of beacons in flight, per document */
export const BEACON_QUOTA = 64 * 1024;

/**
 * The longest request sent in the beacon's URL. Chrome counts only a
 * beacon's body against the quota, so a request in the URL takes none of it:
 * a page that writes 24 ad frames in one task made 48 copies of their
 * scripts through the bridge, about 1.3 KB each in the body, and the quota
 * was spent before any frame ran; every read after threw QuotaExceededError
 * and every script written after was dropped, where natively nothing has a
 * quota to meet. A longer request (a large storage value) goes in the body,
 * as before; Chrome takes URLs of up to 2 MB. The limit is of the request
 * as sealed (the codec's text is URL-safe, and longer than the request).
 */
const URL_REQUEST = 1024 * 1024;

/**
 * Send a beacon of this bundle's document with no body to `url` (the whole
 * request in it), which takes none of the beacon quota and which Chrome
 * sends even when the document unloads in the task that sent it: false when
 * the URL is too long for one or the browser refused it
 */
const SYNC_REQ_NONCE = Math.random().toString(16).slice(2);
let syncReqSeq = 0;

export function beaconInURL(url: string): boolean {
	if (url.length > URL_REQUEST) return false;
	try {
		return navigator.sendBeacon(url);
	} catch (error) {
		return false;
	}
}

/**
 * The beacons in flight a write may bring the document to (the bridge counts
 * the body of every beacon it sent, reads included; a request in the URL has
 * none); the rest of the quota is kept for reads, which cannot go another
 * way.
 */
export const WRITE_BUDGET = BEACON_QUOTA - 24 * 1024;

// A beacon's share of the quota is given back only once the page has run the
// task that completes it, which a page spinning here never does, and the
// browser says nothing when it has. The bytes this bundle's document sent are
// counted here (the snapshot `navigator` is this realm's, so every client the
// bundle runs sends from one document) until a timer well after they were
// sent, by which time their completion has run unless the page never let it.
// A caller with a way around the bridge (an asynchronous write) is held to a
// budget under the quota, so what it leaves is there for the reads, which
// have no other way.
const RELEASE_MS = 100;
const nativeSetTimeout = globalThis.setTimeout;
let inflight = 0;

function byteLength(text: string, over: number) {
	// UTF-8 takes at least one byte and at most three per code unit
	const len = text.length;
	if (len > over) return len;
	if (len * 3 <= over) return len;
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (
			code >= 0xd800 &&
			code <= 0xdbff &&
			i + 1 < len &&
			text.charCodeAt(i + 1) >= 0xdc00 &&
			text.charCodeAt(i + 1) <= 0xdfff
		) {
			bytes += 4;
			i++;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

interface SyncResponse extends Response {
	rawUrl: string;
	rawArrayBuffer: ArrayBuffer;
}

export interface SyncResponseInit extends SyncBody {
	error: { message: string };
	init: ResponseInit;
	url: string;
	more?: { key: string; length: number; base64: boolean };
}

// taken when the bundle loads, before page code can replace them
const objectTag = Reflect.getOwnPropertyDescriptor(
	Object.prototype,
	'toString',
)!.value as () => string;
const isView = ArrayBuffer.isView;

// The answer is read in the cookies of the document that sent the request:
// this bundle's own (the snapshot `navigator` above is its). A client the
// bundle runs in another window (an about:blank child, a popup) sees the same
// jar while its frame is there, but a frame the page removed keeps a document
// with no browsing context, whose cookie reads "" whatever the jar holds:
// Sentry and rrweb on discord.com take functions from a hidden iframe they
// remove at once, and every call through that realm spun to the limit.
const nativeCookie = Reflect.getOwnPropertyDescriptor(
	Document.prototype,
	'cookie',
)!;
const uncurry = Function.prototype.bind.bind(Function.prototype.call);
const getCookie = uncurry(nativeCookie.get!) as (doc: Document) => string;
const setCookie = uncurry(nativeCookie.set!) as (
	doc: Document,
	value: string,
) => void;
// `document` is unforgeable: the live one is the bundle's own
const readCookies = (): string => getCookie(globalThis.document);
const writeCookie = (value: string) => setCookie(globalThis.document, value);

// taken when the bundle loads, like the rest: what tells the controller
const NativeEvent = globalThis.Event;
const dispatchEvent = EventTarget.prototype.dispatchEvent;
const parentOf = Reflect.getOwnPropertyDescriptor(globalThis, 'parent')?.get;
const framesIn = Reflect.getOwnPropertyDescriptor(globalThis, 'length')?.get;
/** how far up, and how far along each window's frames, the controller is looked for */
const KICK_DEPTH = 8;
const KICK_FRAMES = 64;
/**
 * how many frames of a frame of another origin are looked in: the site
 * pool's agents, which are the controllers of their slots' pages, are
 * frames of the controller frame when the hub is one (RemoteController)
 */
const KICK_NESTED = 16;

/**
 * Tell the controller at `directory` that this page waits for the worker
 * inside one of its own tasks. The answer to a synchronous ask comes from
 * the service worker, and a worker the browser stopped (it stops one
 * nothing reached for 30 seconds) starts again knowing no controller: it
 * asks for a handshake, which the controller hears in a task of its own.
 * A controller on this page's thread (the host's document, or the
 * controller frame beside this page's) gets no task while the page spins
 * here, so the first document.cookie or localStorage a page touched after
 * sitting idle froze it for the bridge's whole limit. An event is
 * dispatched where it stands: on every window above this one and on their
 * frames, of a type only the page and its controller know (the address is
 * in no page's reach). Its listener offers the handshake from inside this
 * task (StompController's #standIn); windows of another origin refuse the
 * event, and no other window listens for it.
 */
function kick(from: Window, directory: string) {
	if (!parentOf || !framesIn) return;
	const event = new NativeEvent(`${SW_KICK}${directory}`);
	const tell = (target: Window) => {
		try {
			Reflect.apply(dispatchEvent, target, [event]);
			return true;
		} catch (error) {
			// a window of another origin
			return false;
		}
	};
	const tellIn = (target: Window) => {
		let frames = 0;
		try {
			frames = Reflect.apply(framesIn, target, []);
		} catch (error) {
			// no frames to look in
		}
		for (let index = 0; index < frames && index < KICK_NESTED; index++) {
			try {
				tell(target[index]);
			} catch (error) {
				// gone since it was counted
			}
		}
	};
	let window = from;
	for (let depth = 0; depth < KICK_DEPTH; depth++) {
		let parent: Window | null;
		try {
			parent = Reflect.apply(parentOf, window, []);
		} catch (error) {
			return;
		}
		if (!parent || parent === window) return;
		tell(parent);
		let frames = 0;
		try {
			frames = Reflect.apply(framesIn, parent, []);
		} catch (error) {
			// no frames to look in
		}
		for (let index = 0; index < frames && index < KICK_FRAMES; index++) {
			try {
				const frame = parent[index];
				if (frame !== window && !tell(frame)) tellIn(frame);
			} catch (error) {
				// gone since it was counted
			}
		}
		window = parent;
	}
}

function initText(init: SyncResponseInit): string {
	return init.base64 !== undefined
		? decoder.decode(decodeBase64(init.base64))
		: (init.text ?? '');
}

const EMPTY_ARRAY_BUFFER = new ArrayBuffer(0);

function encodeSyncAsciiOrUtf8(text: string): Uint8Array<ArrayBuffer> {
	const len = text.length;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return encoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return encoder.encode(text);
}

function createResponse(init: SyncResponseInit): SyncResponse {
	if (init.error) {
		throw new TypeError(init.error.message);
	}

	// the bytes the worker read: UTF-8 text encodes back to them exactly
	const rawArrayBuffer =
		init.base64 !== undefined
			? decodeBase64(init.base64).buffer
			: init.text
				? encodeSyncAsciiOrUtf8(init.text).buffer
				: EMPTY_ARRAY_BUFFER;

	const status = init.init.status;
	const response: Response & Partial<SyncResponse> =
		status === 101 || status === 204 || status === 205 || status === 304
			? new Response(undefined, init.init)
			: new Response(rawArrayBuffer, init.init);

	response.rawUrl = init.url;
	response.rawArrayBuffer = rawArrayBuffer;

	return <SyncResponse>response;
}

function parseInit(init: SyncResponseInit) {
	if (init.error) {
		throw new TypeError(init.error.message);
	}

	const parsed = JSON.parse(initText(init));
	const status = init.init.status ?? 200;

	if (status >= 200 && status < 300) {
		return parsed;
	} else {
		throw parsed;
	}
}

function parseAPI(response: SyncResponse) {
	const parsed = JSON.parse(decoder.decode(response.rawArrayBuffer));

	if (response.ok) {
		return parsed;
	} else {
		throw parsed;
	}
}

const API_HEADERS = { 'content-type': 'application/json' };
const apiInit = (args: unknown[]) => ({
	method: 'POST',
	headers: API_HEADERS,
	body: JSON.stringify(args),
});

export default class SyncModule extends Module<DocumentClient> {
	apply() {
		// resource timing asks the worker how a load its kept script response
		// answered was delivered, when a page reads the entry before the
		// worker's note of it has come
		const timing = this.client.getModule(ResourceTimingModule);
		if (timing)
			timing.askKeptLoads = (urls) =>
				this.#json(
					`${this.client.directory}timing/kept`,
					[urls],
					KEPT_LOADS_LIMIT,
				);
		if (!this.client.syncFrozen)
			setSourceLoader((key, start, end) => {
				try {
					const got = this.jsonAPI(
						`${this.client.directory}fsrc`,
						key,
						start,
						end,
					);
					return typeof got === 'string' ? got : null;
				} catch {
					return null;
				}
			});
	}
	#routedSync(): SyncModule | null {
		const client = this.client;
		// STomp's own API (storage, cookies, timing) from a document no
		// worker controls that runs a bundle of its own (an <object>'s or
		// <embed>'s document, a blob: copy): its location resolves no route
		// and nothing it sends reaches the worker, so the nearest document a
		// worker controls asks for it, as one injected into an about:blank
		// document does by running its creator's bundle. A page's own
		// synchronous request is answered as before
		if (client.controlled) return null;
		// the bridge as a getter of that client: a bundle of its own has
		// module classes of its own (DocumentClient.syncBridge)
		const routed = client.routedClient() as {
			syncBridge?: SyncModule;
		} | null;
		const sync =
			routed && routed !== (client as unknown)
				? (routed.syncBridge ?? null)
				: null;
		return sync && sync !== this ? sync : null;
	}
	#json(url: urlLike, args: unknown[], limit?: number) {
		const init = apiInit(args);
		const sync = this.#routedSync();
		if (sync) return parseAPI(sync.fetch(url, init, true, limit));
		return parseInit(this.#send(url, init, true, limit)!);
	}
	jsonAPI(url: urlLike, ...args: any[]) {
		return this.#json(url, args);
	}
	/**
	 * `jsonAPI` for a caller that has another way: null, and nothing sent,
	 * when the request would take this document's beacons in flight past
	 * `budget` bytes or the browser refused it
	 */
	tryJsonAPI(
		budget: number,
		url: urlLike,
		...args: any[]
	): { value: any } | null {
		const init = apiInit(args);
		const sync = this.#routedSync();
		if (sync) {
			const response = sync.fetch(url, init, true, undefined, budget);
			return response && { value: parseAPI(response) };
		}
		const responseInit = this.#send(url, init, true, undefined, budget);
		return responseInit && { value: parseInit(responseInit) };
	}
	/**
	 * Synchronous ServiceWorker fetch API
	 * @param url
	 * @param init
	 * @param loopback goes to serviceworker route that does not fetch external urls
	 */
	fetch(
		url: urlLike,
		init?: Omit<RequestInit, 'signal'> | null,
		loopback?: boolean,
		limit?: number,
	): SyncResponse;
	fetch(
		url: urlLike,
		init: Omit<RequestInit, 'signal'> | null,
		loopback: boolean,
		limit: number | undefined,
		budget: number,
	): SyncResponse | null;
	fetch(
		url: urlLike,
		init: Omit<RequestInit, 'signal'> | null = {},
		loopback = false,
		// a shorter limit than the bridge's own, for a caller that has a
		// fallback
		limit?: number,
		// with one, a request over it is not sent and the answer is null
		budget?: number,
	): SyncResponse | null {
		const safeInit = init ?? {};
		if (loopback) {
			const sync = this.#routedSync();
			if (sync)
				return budget === undefined
					? sync.fetch(url, safeInit, loopback, limit)
					: sync.fetch(url, safeInit, loopback, limit, budget);
		}
		const responseInit = this.#send(url, safeInit, loopback, limit, budget);
		return responseInit && createResponse(responseInit);
	}
	#send(
		url: urlLike,
		init: Omit<RequestInit, 'signal'>,
		loopback: boolean,
		limit?: number,
		budget?: number,
	): SyncResponseInit | null {
		const client = this.client;
		// where a waiting page stops the worker (WebKit), no answer can come:
		// a caller with another way takes it at once, the page's own request
		// goes to the host (../syncRelay.ts)
		const frozen = client.syncFrozen;
		if (frozen && (loopback || limit !== undefined || budget !== undefined)) {
			if (budget !== undefined) return null;
			throw new RangeError(`The synchronous bridge cannot answer ${url}`);
		}
		const processInit: SerializableRequestInit = {};

		processInit.cache = init.cache;
		processInit.credentials = init.credentials;
		processInit.integrity = init.integrity;
		processInit.keepalive = init.keepalive;
		processInit.method = init.method;
		processInit.mode = init.mode;
		processInit.redirect = init.redirect;
		// the worker builds this request itself, so its referrer would be the
		// worker's: the document's routed URL names the initiator instead. A
		// loopback route (storage, cookies) is told who asks in its arguments,
		// and every byte of a beacon counts against the quota
		processInit.referrer =
			init.referrer ?? (loopback ? undefined : location.href);
		processInit.referrerPolicy = init.referrerPolicy;

		// a plain record went nowhere before (its branch tested `=== null`):
		// jsonAPI's content-type never reached the worker
		processInit.headers = headersRecord(init.headers);

		// against this bundle's location, or for a document a worker controls
		// where that resolves nothing (a srcdoc document's location is
		// about:srcdoc), the proxy's scope. One no worker controls (a popup's
		// about:blank) has nothing to send a route to: it throws, as before,
		// and its caller asks a controlled client.
		let resolved: URL;
		try {
			resolved = new URL(url, location.toString());
		} catch (error) {
			if (!client.controlled) throw error;
			resolved = new URL(url, `${client.baseURI.origin}${client.scope}`);
		}
		const data: ProcessData = {
			url: resolved.toString(),
			init: processInit,
		};

		// a binary body goes as its bytes (a UTF-8 decode would replace every
		// byte that is not UTF-8); either kind of buffer, from any realm
		const body = init.body;
		if (typeof body === 'string') {
			data.body = body;
		} else if (isView(body)) {
			data.bodyBase64 = encodeBase64(
				new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
			);
		} else if (
			body !== null &&
			typeof body === 'object' &&
			Reflect.apply(objectTag, body, []) === '[object ArrayBuffer]'
		) {
			data.bodyBase64 = encodeBase64(new Uint8Array(body as ArrayBuffer));
		}

		if (frozen) return deferred('syncRelay')(client, data) as SyncResponseInit;

		const id = `sync-request-${SYNC_REQ_NONCE}-${(++syncReqSeq).toString(36)}`;

		const payload = JSON.stringify({
			id,
			data,
		});
		// sealed with the controller's codec, as a route is: the request
		// names the site, its path and what the page sends, and the URL is
		// one every log of addresses shows
		const query =
			payload.length <= URL_REQUEST ? client.codec.encode(payload) : '';
		const inURL = query !== '' && query.length <= URL_REQUEST;
		const bytes = inURL ? 0 : byteLength(payload, BEACON_QUOTA);
		if (budget !== undefined && inflight + bytes > budget) return null;

		// a beacon is refused (and never sent) when the payload is over the
		// browser's 64 KiB beacon quota, which a large localStorage value hits;
		// spinning for an answer that cannot come would freeze the page
		if (
			!(inURL
				? navigator.sendBeacon(`${queueXHR(client.url)}?r=${query}`)
				: navigator.sendBeacon(queueXHR(client.url), payload))
		) {
			if (budget !== undefined) return null;
			throw withStack(
				new DOMException(
					`The synchronous bridge cannot carry this request to ${url} (beacon refused, likely over the 64 KiB payload limit)`,
					'QuotaExceededError',
				),
			);
		}
		if (bytes) {
			inflight += bytes;
			nativeSetTimeout(() => {
				inflight -= bytes;
			}, RELEASE_MS);
		}

		// the ask for the answer (syncAnswer.ts). A frame holds no parts of
		// its own: where the browser may let the worker answer the ask
		// (Firefox) it makes the part from its top's text, or every read of
		// a frame there waited out the limit. When the browser is known to
		// send sync XHR past the worker (Chrome, WebKit), skip the asker.
		const asker =
			client.syncAnswers === false ? null : partAtHand('syncAnswer');
		const timeout = limit ?? (loopback ? LOOPBACK_TIMEOUT : TIMEOUT);
		const startedAt = Date.now();
		const deadline = startedAt + timeout;
		// an answer this late may be one that cannot come: the controller is
		// told once (see kick)
		let kickAt = startedAt + SYNC_KICK_MS;
		// Pace document.cookie reads so a tight spin does not flood Chromium's
		// Network Service with synchronous Mojo IPCs while the service worker
		// is writing the answer cookie.
		let nextPoll = startedAt;

		for (let cycles = 0; ; cycles++) {
			const now = Date.now();
			if (now >= deadline) break;
			if (cycles > 0 && !asker && now < nextPoll) continue;

			// a piece missing would leave a cut answer, whose last escape decodes
			// to a control character: wait for the whole of it
			// (or in the answer to an ask for them: syncAnswer.ts)
			const asked = asker?.(client, id, deadline);
			if (asked === null) break;
			const cookieText = asked ? readCookies() + asked : readCookies();
			const answer = joinAnswer(cookieText, id);
			if (!answer) {
				if (kickAt && now >= kickAt) {
					kickAt = 0;
					kick(client.global as unknown as Window, client.directory);
				}
				if (!asker) {
					const elapsed = now - startedAt;
					nextPoll = now + (elapsed < 20 ? 1 : elapsed < 100 ? 2 : 4);
				}
				continue;
			}

			// same attributes as the service worker set, or a cross-site frame
			// cannot delete them and they pile up until the next request to the
			// proxy origin fails with 431
			for (const cookieName of answer.names) {
				writeCookie(
					`${cookieName}=; path=/; expires=${EXPIRED_COOKIE}; SameSite=None; Secure`,
				);
			}

			const init = JSON.parse(decodeCookie(answer.value)) as SyncResponseInit;
			// a body too large for one answer, read in parts (server/Sync.ts)
			const more = init.more;
			if (more) {
				let body = '';
				while (body.length < more.length) {
					const part = this.#send(
						`${client.directory}syncPart`,
						apiInit([more.key, body.length]),
						true,
					)!;
					if (part.error) throw new TypeError(part.error.message);
					const status = part.init.status ?? 200;
					if (status < 200 || status >= 300)
						throw new TypeError('A part of the answer was lost');
					body += initText(part);
				}
				init[more.base64 ? 'base64' : 'text'] = body;
			}
			return init;
		}

		throw new RangeError(
			`Reached the ${timeout} ms limit when requesting ${url}`,
		);
	}
}
