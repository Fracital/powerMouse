// What a transport says of how an answer came, beyond its status, headers
// and body: the HTTP version it came over (our epoxy build and stomp-h3 say
// so in `httpVersion`), when its connection's steps happened or that it
// reused one (`connection`), and how many bytes its body came as before the
// transport decoded its Content-Encoding (`encodedBytes`, a function read
// once the body has ended; bodyPort.ts carries its answer across threads
// at the body's end). The BareCompatibleClient the worker fetches with
// makes a Response of the transport's answer and keeps none of it, but it
// keeps the answer's header list as the Response's `rawHeaders`, the same
// array: the facts are noted by that array as the transport answers.

import type {
	ProxyTransport,
	TransferrableResponse,
} from '@mercuryworkshop/proxy-transports';
const HAS_OWN = Object.prototype.hasOwnProperty;

/**
 * When the steps of the connection a request went out on happened, in ms
 * after the transport was asked for it, with Chrome's meanings of what a
 * client over wisp can see: a lookup the request waited for (the HTTPS
 * record's), the wisp stream asked for, the TLS ClientHello written (the
 * QUIC Initial sent), the handshake done, the request's head written. A
 * connection that had carried a request before is `reused`, with only the
 * request's time.
 */
export interface ConnectionTimes {
	reused: boolean;
	dnsStart?: number;
	dnsEnd?: number;
	connectStart?: number;
	secureStart?: number;
	connectEnd?: number;
	requestStart?: number;
}

/** the steps of ConnectionTimes, in their order */
export const CONNECTION_STEPS = [
	'dnsStart',
	'dnsEnd',
	'connectStart',
	'secureStart',
	'connectEnd',
	'requestStart',
] as const;

/** how many bytes a body came as before its Content-Encoding was decoded, once it has ended */
export type EncodedBytes = () => number | undefined;

/** how an answer came */
export interface ResponseFacts {
	/** the protocol as Chrome names it in resource timing, or null when the transport does not say */
	protocol: string | null;
	/** its connection's times, or null when the transport does not say */
	connection: ConnectionTimes | null;
	/** its body's bytes before decoding, or null when the transport does not count them */
	encodedBytes: EncodedBytes | null;
}

const noted = new WeakMap<object, ResponseFacts>();
/**
 * The protocol a response came over as Chrome names it (nextHopProtocol),
 * from a transport's `httpVersion` ("1.1", "2", "3"), or null for none
 */
export function chromeProtocol(version: unknown): string | null {
	if (typeof version !== 'string') return null;
	switch (version) {
		case '2':
		case '2.0':
		case 'h2':
		case 'HTTP/2':
		case 'HTTP/2.0':
		case 'http/2':
		case 'http/2.0':
			return 'h2';
		case '1.1':
		case 'HTTP/1.1':
		case 'http/1.1':
			return 'http/1.1';
		case '3':
		case 'h3':
		case 'HTTP/3':
		case 'http/3':
			return 'h3';
		case '1.0':
		case 'HTTP/1.0':
		case 'http/1.0':
			return 'http/1.0';
		case '0.9':
		case 'HTTP/0.9':
		case 'http/0.9':
			return 'http/0.9';
	}
	const norm = version.trim().toLowerCase();
	switch (norm.startsWith('http/') ? norm.slice(5) : norm) {
		case '3':
		case 'h3':
			return 'h3';
		case '2':
		case '2.0':
		case 'h2':
			return 'h2';
		case '1.1':
			return 'http/1.1';
		case '1.0':
			return 'http/1.0';
		case '0.9':
			return 'http/0.9';
		default:
			return null;
	}
}

/** a transport's `connection`, checked; null when it is not one */
export function connectionTimes(value: unknown): ConnectionTimes | null {
	if (typeof value !== 'object' || value === null) return null;
	const given = value as Record<string, unknown>;
	if (typeof given.reused !== 'boolean') return null;
	const times: ConnectionTimes = { reused: given.reused };
	for (let i = 0; i < CONNECTION_STEPS.length; i++) {
		const step = CONNECTION_STEPS[i];
		const time = given[step];
		if (typeof time === 'number' && Number.isFinite(time) && time >= 0)
			times[step] = time;
	}
	return times;
}

/** `times` moved `by` ms later (the time from the request's arrival to the transport's call) */
export function laterConnection(
	times: ConnectionTimes,
	by: number,
): ConnectionTimes {
	const later: ConnectionTimes = { reused: times.reused };
	for (let i = 0; i < CONNECTION_STEPS.length; i++) {
		const step = CONNECTION_STEPS[i];
		const val = times[step];
		if (val !== undefined) later[step] = val + by;
	}
	return later;
}

/** a transport answer's `encodedBytes`, or null when it has none */
export function encodedBytesOf(response: object): EncodedBytes | null {
	const counted = (response as { encodedBytes?: unknown }).encodedBytes;
	return typeof counted === 'function' ? (counted as EncodedBytes) : null;
}

/**
 * `response` without its `encodedBytes` (a function, which no structured
 * clone carries), and that function
 */
export function withoutEncodedBytes<T extends object>(
	response: T,
): [Omit<T, 'encodedBytes'>, EncodedBytes | null] {
	const counted = encodedBytesOf(response);
	if (!counted) return [response, null];
	const rest = { ...response } as T & { encodedBytes?: unknown };
	delete rest.encodedBytes;
	return [rest, counted];
}

/**
 * A copy of `response` with `changes`, keeping its `encodedBytes`: our
 * epoxy build makes it not enumerable, so that a host posting the answer on
 * as it is drops it instead of failing the clone, and a spread drops it too
 */
export function changedResponse<T extends object>(
	response: T,
	changes: Partial<T>,
): T {
	const changed = { ...response, ...changes };
	const counted = encodedBytesOf(response);
	if (counted && !HAS_OWN.call(changes, 'encodedBytes'))
		Object.defineProperty(changed, 'encodedBytes', {
			value: counted,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	return changed;
}

/** what the transport said of the answer whose header list is `rawHeaders` */
export function factsOf(rawHeaders: unknown): ResponseFacts | undefined {
	return typeof rawHeaders === 'object' && rawHeaders !== null
		? noted.get(rawHeaders)
		: undefined;
}

/** note what the transport says of `response` */
export function noteFacts(response: TransferrableResponse) {
	const headers = (response as { headers?: unknown }).headers;
	if (typeof headers !== 'object' || headers === null) return;
	noted.set(headers, {
		protocol: chromeProtocol(
			(response as { httpVersion?: unknown }).httpVersion,
		),
		connection: connectionTimes(
			(response as { connection?: unknown }).connection,
		),
		encodedBytes: encodedBytesOf(response),
	});
}

/**
 * `transport` as it is, but that what each of its answers says of itself is
 * noted (factsOf). Its own methods run on it, not on the wrapper: a class
 * with private fields refuses a `this` that is not itself.
 */
export function notingFacts(transport: ProxyTransport): ProxyTransport {
	const request: ProxyTransport['request'] = async (
		remote,
		method,
		body,
		headers,
		signal,
	) => {
		const response = await transport.request(
			remote,
			method,
			body,
			headers,
			signal,
		);
		noteFacts(response);
		return response;
	};
	const bound = new WeakMap<object, unknown>();
	return new Proxy(transport, {
		get(target, key) {
			if (key === 'request') return request;
			const value = Reflect.get(target, key, target);
			if (typeof value !== 'function') return value;
			let cached = bound.get(value);
			if (cached === undefined) {
				cached = value.bind(target);
				bound.set(value, cached);
			}
			return cached;
		},
		set(target, key, value) {
			return Reflect.set(target, key, value, target);
		},
	});
}

// (a token, which needs no quotes and holds no comma, for whatever reads
// the header as a list: Fetch.ts takes the marks out of it)
/** a 0.1 ms figure, or x for a step not seen */
const figure = (time: number | undefined) =>
	time === undefined ? 'x' : String(Math.round(time * 10) / 10);

/** the description of CONNECTION_MARKER (messages.ts) for `times` */
export function connectionMark(times: ConnectionTimes): string {
	return times.reused
		? `r_${figure(times.requestStart)}`
		: `${figure(times.dnsStart)}_${figure(times.dnsEnd)}_${figure(times.connectStart)}_${figure(times.secureStart)}_${figure(times.connectEnd)}_${figure(times.requestStart)}`;
}

function parseMarkTimeRange(
	text: string,
	start: number,
	end: number,
): number | undefined {
	const len = end - start;
	if (len === 0) return undefined;
	if (len === 1 && text.charCodeAt(start) === 120) return undefined;
	let i = start;
	let dot = -1;
	let intPart = 0;
	let fracDiv = 1;
	while (i < end) {
		const c = text.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intPart = intPart * 10 + (c - 48);
			if (dot !== -1) fracDiv *= 10;
			i++;
			continue;
		}
		if (c === 46 && dot === -1 && i > start && i + 1 < end) {
			dot = i;
			i++;
			continue;
		}
		return undefined;
	}
	if (len > 15) return Number(text.slice(start, end));
	return dot === -1 ? intPart : intPart / fracDiv;
}

/** CONNECTION_MARKER's description read back; null when it is not one */
export function readConnectionMark(text: string): ConnectionTimes | null {
	const len = text.length;
	if (len >= 2 && text.charCodeAt(0) === 114 && text.charCodeAt(1) === 95) {
		if (text.indexOf('_', 2) !== -1) return null;
		const requestStart = parseMarkTimeRange(text, 2, len);
		return requestStart === undefined
			? { reused: true }
			: { reused: true, requestStart };
	}
	const s0 = text.indexOf('_');
	if (s0 === -1) return null;
	const s1 = text.indexOf('_', s0 + 1);
	if (s1 === -1) return null;
	const s2 = text.indexOf('_', s1 + 1);
	if (s2 === -1) return null;
	const s3 = text.indexOf('_', s2 + 1);
	if (s3 === -1) return null;
	const s4 = text.indexOf('_', s3 + 1);
	if (s4 === -1 || text.indexOf('_', s4 + 1) !== -1) return null;
	const times: ConnectionTimes = { reused: false };
	const dnsStart = parseMarkTimeRange(text, 0, s0);
	if (dnsStart !== undefined) times.dnsStart = dnsStart;
	const dnsEnd = parseMarkTimeRange(text, s0 + 1, s1);
	if (dnsEnd !== undefined) times.dnsEnd = dnsEnd;
	const connectStart = parseMarkTimeRange(text, s1 + 1, s2);
	if (connectStart !== undefined) times.connectStart = connectStart;
	const secureStart = parseMarkTimeRange(text, s2 + 1, s3);
	if (secureStart !== undefined) times.secureStart = secureStart;
	const connectEnd = parseMarkTimeRange(text, s3 + 1, s4);
	if (connectEnd !== undefined) times.connectEnd = connectEnd;
	const requestStart = parseMarkTimeRange(text, s4 + 1, len);
	if (requestStart !== undefined) times.requestStart = requestStart;
	return times;
}
