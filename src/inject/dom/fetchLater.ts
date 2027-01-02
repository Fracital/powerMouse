// fetchLater's call (src/inject/dom/modules/Navigator.ts keeps the hook): a
// deferred part of the document bundle (./deferred.ts), made at a
// document's first call, before the browser's fetchLater is called. Its top
// level reads no global (./deferredParts.ts).
import { isRequest } from '../modules/Fetch';
import { catchRequiredArguments } from '../modules/Proxy';
import { withStack } from '../nativeErrors';
import type DocumentClient from './Client';

const ignore = () => {};
const KEEPALIVE_ONLY: RequestInit = { keepalive: true };

/** what the hook took before any page script ran */
export interface FetchLaterRealm {
	client: DocumentClient;
	global: typeof globalThis;
	/** each FetchLaterResult the hook made, with whether it was sent */
	states: { set(key: object, value: { activated: boolean }): unknown };
	resultPrototype: object;
	/** the hooked fetch (routed), the browser's setTimeout and listener calls */
	fetch: Function;
	setTimeout: Function;
	add: Function;
	remove: Function;
	/** the browser's Request url getter */
	requestURL: Function;
}

const failed = (message: string) =>
	`Failed to execute 'fetchLater' on 'Window': ${message}`;

/**
 * fetchLater(input, init), made with the page's own fetch (keepalive,
 * routed like any) once `activateAfter` has passed or as the document goes
 * (pagehide), unless its signal aborted first; `target` is the browser's,
 * which refuses what is not deferred here
 */
export function fetchLater(
	{
		client,
		global,
		states,
		resultPrototype,
		fetch,
		setTimeout,
		add,
		remove,
		requestURL,
	}: FetchLaterRealm,
	target: Function,
	that: unknown,
	args: unknown[],
) {
	catchRequiredArguments(args.length, 1, 'Window', 'fetchLater', global);
	const request = isRequest(args[0]) ? args[0] : null;
	let url: URL;
	try {
		url = request
			? new URL(Reflect.apply(requestURL, request, []) as string)
			: new URL(String(args[0]), client.baseHref);
	} catch (error) {
		// the browser's own TypeError for a URL that does not parse
		return Reflect.apply(target, that, args);
	}
	// (no http(s) URL: the browser's own refusal, which sends nothing)
	if (url.protocol !== 'http:' && url.protocol !== 'https:')
		return Reflect.apply(target, that, args);
	const rawInit = args[1] as
		(RequestInit & { activateAfter?: number }) | null | undefined;
	let activateAfter: number | undefined;
	let signal: AbortSignal | null | undefined;
	let init: RequestInit | null = null;
	if (rawInit !== undefined && rawInit !== null)
		({ activateAfter, signal, ...init } = rawInit);
	const after = activateAfter === undefined ? undefined : Number(activateAfter);
	// what the browser refuses before it defers anything
	if (after !== undefined && !(after >= 0))
		throw new global.RangeError(
			failed("fetchLater's activateAfter cannot be negative."),
		);
	if (signal?.aborted)
		throw withStack(
			new global.DOMException(
				failed('The user aborted a fetchLater request.'),
				'AbortError',
			),
		);
	const body = init?.body;
	if (body !== undefined && body !== null) {
		if (body instanceof global.ReadableStream)
			throw new global.TypeError(
				failed("fetchLater doesn't support body with unknown length."),
			);
		const rawMethod = String(
			init?.method ?? (request ? Reflect.get(request, 'method') : 'GET'),
		);
		const isGetOrHead =
			rawMethod === 'GET' ||
			rawMethod === 'HEAD' ||
			rawMethod === 'get' ||
			rawMethod === 'head' ||
			(rawMethod.length === 3 &&
				(rawMethod.charCodeAt(0) | 32) === 103 &&
				(rawMethod.charCodeAt(1) | 32) === 101 &&
				(rawMethod.charCodeAt(2) | 32) === 116) ||
			(rawMethod.length === 4 &&
				(rawMethod.charCodeAt(0) | 32) === 104 &&
				(rawMethod.charCodeAt(1) | 32) === 101 &&
				(rawMethod.charCodeAt(2) | 32) === 97 &&
				(rawMethod.charCodeAt(3) | 32) === 100);
		if (isGetOrHead)
			throw new global.TypeError(
				failed('Request with GET/HEAD method cannot have body.'),
			);
	}
	const state = { activated: false };
	const result = Object.create(resultPrototype) as object;
	states.set(result, state);
	const send = () => {
		if (state.activated || signal?.aborted) return;
		state.activated = true;
		Reflect.apply(remove, global, pagehideArgs);
		if (init !== null) init.keepalive = true;
		const sent = Reflect.apply(fetch, global, [
			request ?? url.href,
			init ?? KEEPALIVE_ONLY,
		]) as Promise<unknown>;
		// (what the site answers is no one's: fetchLater has no response)
		sent.catch(ignore);
	};
	const pagehideArgs = ['pagehide', send];
	Reflect.apply(add, global, pagehideArgs);
	if (after !== undefined) Reflect.apply(setTimeout, global, [send, after]);
	return result;
}
