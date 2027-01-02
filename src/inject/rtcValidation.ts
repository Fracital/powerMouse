/**
 * What Chrome says to a bad RTCPeerConnection configuration, data channel
 * dictionary, remote description or candidate, without a connection of the
 * browser's to ask: its conversions of the dictionaries (members read in
 * name order), Blink's checks of the ICE servers, WebRTC's parsers of an
 * ICE server URL, a session description and a candidate line, and its
 * checks of a remote description. Every text here was measured on Chrome
 * 152 and 156 (webrtc suite: the same calls natively and proxied).
 */

import type { CodecCapability } from '../rtc/protocol';
import { isArray } from './dom/rtcStackGlobals';

/** an error of the browser's: `name` is TypeError or a DOMException name */
export class Refusal {
	constructor(
		public name: string,
		public message: string,
	) {}
}
const refuse = (message: string, name = 'TypeError'): never => {
	throw new Refusal(name, message);
};

const isObject = (value: unknown): value is Record<PropertyKey, unknown> =>
	(typeof value === 'object' && value !== null) || typeof value === 'function';

/** a UTF-8 length, as the browser measures a label */
export const utf8Length = (text: string) => {
	let length = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit < 0x80) length += 1;
		else if (unit < 0x800) length += 2;
		else if (
			unit >= 0xd800 &&
			unit < 0xdc00 &&
			(text.charCodeAt(i + 1) & 0xfc00) === 0xdc00
		) {
			length += 4;
			i++;
		} else length += 3;
	}
	return length;
};

// --- WebIDL ---

const HAS_SURROGATE_RE = /[\uD800-\uDFFF]/;
const LONE_SURROGATE_RE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const EMPTY: [] = [];

/** a USVString: a surrogate without its pair reads U+FFFD */
const wellFormed = (text: string) =>
	HAS_SURROGATE_RE.test(text)
		? text.replace(LONE_SURROGATE_RE, '\uFFFD')
		: text;

/** an integer type with [EnforceRange] */
const enforced = (value: unknown, max: number, type: string): number => {
	const number = +(value as number);
	if (number !== number) refuse(`Value is not of type '${type}'.`);
	if (number === Infinity || number === -Infinity)
		refuse(`Value is infinite and not of type '${type}'.`);
	const whole = Math.trunc(number);
	if (whole < 0 || whole > max)
		refuse(`Value is outside the '${type}' value range.`);
	return whole + 0;
};
/** unsigned short without it: modulo 65536 */
const wrapped = (value: unknown) => (+(value as number) & 0xffff) >>> 0;
const enumerated = (value: unknown, values: string[], type: string) => {
	const text = `${value as string}`;
	if (!values.includes(text))
		refuse(
			`The provided value '${text}' is not a valid enum value of type ${type}.`,
		);
	return text;
};
const sequence = <T>(value: unknown, each: (item: unknown) => T): T[] => {
	if (!isObject(value))
		return refuse('The provided value cannot be converted to a sequence.');
	const method = value[Symbol.iterator];
	if (typeof method !== 'function')
		return refuse('The object must have a callable @@iterator property.');
	// an array is stepped as the native array iterator steps it, as Chrome
	// does: it calls none of the iteration natives, which the page may
	// have replaced (access-tamper)
	const iterator = (
		isArray(value) ? ownIterable(value) : Reflect.apply(method, value, [])
	) as Iterator<unknown>;
	const next = iterator.next;
	const out: T[] = [];
	for (;;) {
		const step = Reflect.apply(
			next,
			iterator,
			EMPTY,
		) as IteratorResult<unknown>;
		if (step.done) return out;
		out.push(each(step.value));
	}
};
/** the members of a dictionary, each read once, in the order asked */
const reader = (source: Record<PropertyKey, unknown>, dictionary: string) => {
	return <T>(name: string, convert: (value: unknown) => T): T | undefined => {
		const value = source[name];
		if (value === undefined) return undefined;
		try {
			return convert(value);
		} catch (error) {
			if (error instanceof Refusal)
				error.message = `Failed to read the '${name}' property from '${dictionary}': ${error.message}`;
			throw error;
		}
	};
};

// --- RTCConfiguration ---

export interface IceServer {
	credential: string;
	urls: string[];
	username: string;
}
export interface Configuration {
	alwaysNegotiateDataChannels: boolean;
	bundlePolicy: string;
	certificates: unknown[];
	encodedInsertableStreams: boolean;
	iceCandidatePoolSize: number;
	iceServers: IceServer[];
	iceTransportPolicy: string;
	rtcpMuxPolicy: string;
}
interface RawServer {
	credential?: string;
	url?: string;
	urls?: string[];
	username?: string;
}

const BUNDLE_POLICIES = ['balanced', 'max-compat', 'max-bundle'];
const POLICIES = ['all', 'relay'];
const RTCP_MUX_POLICIES = ['require', 'negotiate'];

/**
 * A page's configuration as the browser converts and checks it, before
 * WebRTC reads the servers (`serversRefusal`). `legacy`: the browser still
 * reads `iceTransports`. `expires`: an RTCCertificate's expiry, which
 * throws for anything else.
 */
export function configuration(
	config: unknown,
	legacy: boolean,
	expires: (certificate: unknown) => number,
): Configuration {
	if (config !== undefined && config !== null && !isObject(config))
		refuse("The provided value is not of type 'RTCConfiguration'.");
	const read = reader(
		(config ?? {}) as Record<string, unknown>,
		'RTCConfiguration',
	);
	const alwaysNegotiateDataChannels = read(
		'alwaysNegotiateDataChannels',
		Boolean,
	);
	const bundlePolicy = read('bundlePolicy', (value) =>
		enumerated(value, BUNDLE_POLICIES, 'RTCBundlePolicy'),
	);
	const certificates = read('certificates', (value) =>
		sequence(value, (certificate) => {
			try {
				expires(certificate);
			} catch (error) {
				refuse("Failed to convert value to 'RTCCertificate'.");
			}
			return certificate;
		}),
	);
	const encodedInsertableStreams = read('encodedInsertableStreams', Boolean);
	const iceCandidatePoolSize = read('iceCandidatePoolSize', (value) =>
		enforced(value, 255, 'octet'),
	);
	const raw = read('iceServers', (value) =>
		sequence(value, (server): RawServer => {
			if (server === undefined || server === null) return {};
			if (!isObject(server))
				return refuse("The provided value is not of type 'RTCIceServer'.");
			const member = reader(server, 'RTCIceServer');
			const text = (value: unknown) => `${value as string}`;
			const credential = member('credential', text);
			const url = member('url', text);
			const urls = member('urls', (value) =>
				isObject(value) &&
				value[Symbol.iterator] !== undefined &&
				value[Symbol.iterator] !== null
					? sequence(value, text)
					: [text(value)],
			);
			const username = member('username', text);
			return { credential, url, urls, username };
		}),
	);
	const policy = read('iceTransportPolicy', (value) =>
		enumerated(value, POLICIES, 'RTCIceTransportPolicy'),
	);
	const transports = legacy
		? read('iceTransports', (value) =>
				enumerated(value, POLICIES, 'RTCIceTransportPolicy'),
			)
		: undefined;
	const rtcpMuxPolicy = read('rtcpMuxPolicy', (value) =>
		enumerated(value, RTCP_MUX_POLICIES, 'RTCRtcpMuxPolicy'),
	);

	const iceServers: IceServer[] = [];
	for (const server of raw ?? []) {
		const list =
			server.urls ?? (server.url !== undefined ? [server.url] : null);
		if (!list) return refuse('Malformed RTCIceServer');
		const urls: string[] = [];
		for (const text of list) {
			if (!text || text.indexOf(':') === -1) {
				return refuse(`'${text}' is not a valid URL.`, 'SyntaxError');
			}
			let url: URL;
			try {
				url = new URL(text);
			} catch (error) {
				return refuse(`'${text}' is not a valid URL.`, 'SyntaxError');
			}
			const query = url.search.slice(1);
			const turn = url.protocol === 'turn:' || url.protocol === 'turns:';
			let valid = query === '';
			if (turn && !valid) {
				const qlen = query.length;
				let qi = 0;
				while (qi < qlen && query.charCodeAt(qi) === 61) qi++;
				if (query.startsWith('transport=', qi)) {
					for (let qj = qi + 10; qj < qlen; qj++) {
						if (query.charCodeAt(qj) !== 61) {
							valid = true;
							break;
						}
					}
				}
			}
			if (!turn && url.protocol !== 'stun:' && url.protocol !== 'stuns:')
				valid = false;
			if (!valid)
				refuse(`'${text}' is not a valid stun or turn URL.`, 'SyntaxError');
			if (
				turn &&
				(server.username === undefined || server.credential === undefined)
			)
				refuse(
					'Both username and credential are required when the URL scheme is "turn" or "turns".',
					'InvalidAccessError',
				);
			urls.push(url.href);
		}
		iceServers.push({
			credential: server.credential ?? '',
			urls,
			username: server.username ?? '',
		});
	}
	const now = Date.now();
	for (const certificate of certificates ?? [])
		if (expires(certificate) <= now)
			refuse('Expired certificate(s).', 'InvalidAccessError');
	return {
		alwaysNegotiateDataChannels: alwaysNegotiateDataChannels ?? false,
		bundlePolicy: bundlePolicy ?? 'balanced',
		certificates: certificates ?? [],
		encodedInsertableStreams: encodedInsertableStreams ?? false,
		iceCandidatePoolSize: iceCandidatePoolSize ?? 0,
		iceServers,
		iceTransportPolicy: policy ?? transports ?? 'all',
		rtcpMuxPolicy: rtcpMuxPolicy ?? 'require',
	};
}

// a host of an ICE server URL: RFC 3986's reg-name
const HOST = /^[A-Za-z0-9!$%&'()*+,\-.;=_~]+$/;
const UDP_TCP_RE = /^(?:udp|tcp)$/i;
const DIGITS_RE = /^\d+$/;
const INT_RE = /^-?\d+$/;

/** what WebRTC says to the servers of a converted configuration, or null */
export function serversRefusal(servers: IceServer[]): Refusal | null {
	const syntax = (what: string) =>
		new Refusal('SyntaxError', `ICE server parsing failed: ${what}`);
	const invalid = (what: string) =>
		new Refusal('InvalidAccessError', `ICE server parsing failed: ${what}`);
	for (const server of servers) {
		if (!server.urls.length) return syntax('Empty uri.');
		for (const url of server.urls) {
			const q = url.indexOf('?');
			if (q >= 0 && url.indexOf('?', q + 1) < 0) {
				const eq = url.indexOf('=', q + 1);
				const key = eq < 0 ? url.slice(q + 1) : url.slice(q + 1, eq);
				if (key !== 'transport')
					return syntax('Invalid transport parameter key.');
				const eq2 = eq < 0 ? -1 : url.indexOf('=', eq + 1);
				const val =
					eq < 0 ? '' : eq2 < 0 ? url.slice(eq + 1) : url.slice(eq + 1, eq2);
				if (val !== 'udp' && val !== 'tcp' && !UDP_TCP_RE.test(val))
					return syntax('Transport parameter should always be udp or tcp.');
			}
			const base = q < 0 ? url : url.slice(0, q);
			const colon = base.indexOf(':');
			const scheme = base.slice(0, colon);
			const rest = base.slice(colon + 1);
			if (!rest) return syntax('Invalid transport parameter in ICE URI');
			if (rest.includes('@'))
				return syntax('Invalid url with long deprecated user@host syntax');
			const format = syntax('Invalid hostname format');
			let host: string;
			let port: string | null = null;
			if (rest[0] === '[') {
				const close = rest.lastIndexOf(']');
				if (close < 0) return format;
				if (rest.indexOf(':', close) >= 0) port = rest.slice(close + 2);
				host = rest.slice(1, close);
				if (!host) return format;
			} else {
				const at = rest.indexOf(':');
				host = at < 0 ? rest : rest.slice(0, at);
				if (at >= 0) port = rest.slice(at + 1);
				if (!host) return format;
			}
			if (port !== null) {
				if (port === '') return format;
				if (!DIGITS_RE.test(port)) return syntax('Invalid port');
				if (port.length > 10 || +port > 0x7fffffff) return format;
			}
			if (rest[0] !== '[' && !HOST.test(host)) return format;
			if (port !== null && (+port < 1 || +port > 65535))
				return syntax('Invalid port');
			if (scheme === 'turn' || scheme === 'turns') {
				if (!server.username || !server.credential)
					return invalid('TURN server with empty username or password');
				if (utf8Length(server.username) > 509)
					return invalid('TURN server username is too long');
			}
		}
	}
	return null;
}

// --- RTCDataChannelInit ---

export interface ChannelInit {
	label: string;
	ordered: boolean;
	maxPacketLifeTime: number | null;
	maxRetransmits: number | null;
	protocol: string;
	negotiated: boolean;
	id: number | null;
}

/** the dictionary alone: what is wrong with it is said before a closed connection is */
export function channelInit(
	label: unknown,
	init: unknown,
	enforce: boolean,
): ChannelInit {
	const name = wellFormed(`${label as string}`);
	if (init !== undefined && init !== null && !isObject(init))
		refuse("The provided value is not of type 'RTCDataChannelInit'.");
	const read = reader(
		(init ?? {}) as Record<string, unknown>,
		'RTCDataChannelInit',
	);
	const short = (value: unknown) =>
		enforce ? enforced(value, 65535, 'unsigned short') : wrapped(value);
	const id = read('id', (value) => enforced(value, 65535, 'unsigned short'));
	const maxPacketLifeTime = read('maxPacketLifeTime', short);
	const maxRetransmits = read('maxRetransmits', short);
	const negotiated = read('negotiated', Boolean) ?? false;
	const ordered = read('ordered', Boolean) ?? true;
	const protocol =
		read('protocol', (value) => wellFormed(`${value as string}`)) ?? '';
	return {
		label: name,
		ordered,
		maxPacketLifeTime: maxPacketLifeTime ?? null,
		maxRetransmits: maxRetransmits ?? null,
		protocol,
		negotiated,
		id: id ?? null,
	};
}
/** the checks of createDataChannel itself, on an open connection */
export function channelChecked(init: ChannelInit): ChannelInit {
	if (utf8Length(init.label) > 65535) refuse('RTCDataChannel label too long');
	if (utf8Length(init.protocol) > 65535)
		refuse('RTCDataChannel protocol too long');
	if (init.negotiated && init.id === null)
		refuse('RTCDataChannel must have id set if negotiated is true');
	if (init.maxPacketLifeTime !== null && init.maxRetransmits !== null)
		refuse('RTCDataChannel cannot have both max retransmits and max lifetime');
	if (init.id !== null && init.id > 65534)
		refuse('RTCDataChannel cannot have id > 65534');
	return init.negotiated || init.id === null ? init : { ...init, id: null };
}

// --- session descriptions ---

export interface Section {
	kind: 'data' | 'audio' | 'video' | 'unsupported';
	mid: string;
	rejected: boolean;
	rtp: boolean;
	mux: boolean;
	ufrag: string;
	pwd: string;
	fingerprint: boolean;
	/** a=setup, lower case, or '' */
	setup: string;
}
export interface Description {
	sections: Section[];
	/** the mids of each BUNDLE group */
	bundles: string[][];
}
/** where WebRTC's parser stopped: the line, and what it says of it */
export interface ParseFailure {
	line: string;
	description: string;
}

/** a decimal integer as WebRTC reads one (an int), or null */
const integer = (text: string): number | null =>
	INT_RE.test(text) && Math.abs(+text) <= 0x7fffffff ? +text : null;
const unsigned = (text: string, max: number): number | null =>
	DIGITS_RE.test(text) && +text <= max ? +text : null;
/** the value of `a=name:value`, or null without a colon */
const valueOf = (line: string): string | null => {
	const colon = line.indexOf(':');
	return colon < 0 ? null : line.slice(colon + 1);
};

/**
 * A candidate line (with or without `a=`) as the browser writes it back in
 * a description, or what its parser says is wrong with it.
 */
export function candidateLine(text: string): string | ParseFailure {
	let line = text;
	const end = line.indexOf('\n');
	if (end >= 0) line = line.slice(0, end);
	if (line.endsWith('\r')) line = line.slice(0, -1);
	const fail = (description: string) => ({ line, description });
	const body = line.startsWith('a=') ? line.slice(2) : line;
	if (!body.startsWith('candidate:'))
		return fail('Expect line: candidate:<candidate-str>');
	const rawLen = body.length;
	let fp = 10;
	const nextField = (): string | null => {
		if (fp > rawLen) return null;
		const sp = body.indexOf(' ', fp);
		const f = sp < 0 ? body.slice(fp) : body.slice(fp, sp);
		fp = sp < 0 ? rawLen + 1 : sp + 1;
		return f;
	};
	const f0 = nextField();
	const f1 = nextField();
	const f2 = nextField();
	const f3 = nextField();
	const f4 = nextField();
	const f5 = nextField();
	const f6 = nextField();
	const f7 = nextField();
	if (
		f0 === null ||
		f1 === null ||
		f2 === null ||
		f3 === null ||
		f4 === null ||
		f5 === null ||
		f6 !== 'typ' ||
		f7 === null
	)
		return fail('Expect at least 8 fields.');
	const number = (field: string, max = 0) =>
		max ? unsigned(field, max) : integer(field);
	const bad = (field: string) => fail(`Invalid value: ${field}.`);
	const component = number(f1);
	if (component === null) return bad(f1);
	const priority = number(f3, 0xffffffff);
	if (priority === null) return bad(f3);
	let port = number(f5);
	if (port === null) return bad(f5);
	if (port < 0 || port > 65535) return fail('Invalid port');
	let protocol: string;
	switch (f2) {
		case 'udp':
		case 'UDP':
			protocol = 'udp';
			break;
		case 'tcp':
		case 'TCP':
			protocol = 'tcp';
			break;
		case 'ssltcp':
			protocol = 'ssltcp';
			break;
		default:
			protocol = f2.toLowerCase();
			break;
	}
	if (protocol !== 'udp' && protocol !== 'tcp' && protocol !== 'ssltcp')
		return fail('Unsupported transport type');
	const type = f7;
	if (
		type !== 'host' &&
		type !== 'srflx' &&
		type !== 'relay' &&
		type !== 'prflx'
	)
		return fail('Unsupported candidate type');
	let curName = nextField();
	let curVal = curName !== null ? nextField() : null;
	const advance = () => {
		curName = nextField();
		curVal = curName !== null ? nextField() : null;
	};
	let related = '';
	if (curName === 'raddr' && curVal !== null) {
		related = ` raddr ${curVal} rport 0`;
		advance();
	}
	if (curName === 'rport' && curVal !== null) {
		const rport = number(curVal);
		if (rport === null) return bad(curVal);
		if (rport < 0 || rport > 65535) return fail('Invalid port');
		related = `${related ? related.slice(0, -8) : ' raddr '} rport ${rport}`;
		advance();
	}
	let tcptype = '';
	if (curName === 'tcptype' && curVal !== null) {
		tcptype = curVal;
		advance();
		if (tcptype !== 'active' && tcptype !== 'passive' && tcptype !== 'so')
			return fail('Invalid TCP candidate type');
		if (protocol === 'udp') return fail('Invalid non-TCP candidate');
	} else if (protocol !== 'udp') tcptype = 'passive';
	let generation = 0;
	let extensions = '';
	while (curName !== null && curVal !== null) {
		const name = curName;
		const value = curVal;
		if (name === 'generation') {
			const read = number(value, 0xffffffff);
			if (read === null) return bad(value);
			generation = read;
		} else if (name === 'network-id' || name === 'network-cost') {
			const read = number(value, 0xffff);
			if (read === null) return bad(value);
			if (read > 0)
				extensions += ` ${name} ${name === 'network-cost' ? Math.min(read, 999) : read}`;
		}
		advance();
	}
	// an active TCP candidate has no port to connect to
	if (tcptype === 'active' && protocol === 'tcp') port = 9;
	return (
		`candidate:${f0} ${component} ${protocol} ${priority} ${f4} ${port} typ ${type}${related}` +
		`${protocol === 'tcp' ? ` tcptype ${tcptype}` : ''} generation ${generation}${extensions}`
	);
}

function isDigest(s: string): boolean {
	switch (s) {
		case 'sha-1':
		case 'sha-224':
		case 'sha-256':
		case 'sha-384':
		case 'sha-512':
			return true;
		default:
			return false;
	}
}
function canonicalRole(value: string): string | null {
	switch (value) {
		case 'active':
		case 'passive':
		case 'actpass':
		case 'holdconn':
			return value;
		default: {
			const lower = value.toLowerCase();
			switch (lower) {
				case 'active':
				case 'passive':
				case 'actpass':
				case 'holdconn':
					return lower;
				default:
					return null;
			}
		}
	}
}
const FINGERPRINT_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){0,63}$/i;
const DTLS_SCTP_RE = /^(?:(?:UDP|TCP)\/)?DTLS\/SCTP$/;
const ICE_CHARS_RE = /^[A-Za-z0-9+/\-=#_]*$/;

/** a description's text through WebRTC's parser: what the checks need of it, or where it stopped */
export function parseDescription(sdp: string): Description | ParseFailure {
	let pos = 0;
	const lineAt = (from: number) => {
		let end = sdp.indexOf('\n', from);
		if (end < 0) return sdp.slice(from);
		if (end > 0 && sdp[end - 1] === '\r') end--;
		return sdp.slice(from, Math.max(end, from));
	};
	const failHere = (description: string): ParseFailure => ({
		line: lineAt(pos),
		description,
	});
	/** the next line when it is one (`x=...`, no space after the sign but for s=) */
	const next = (type?: string): string | null => {
		const end = sdp.indexOf('\n', pos);
		if (end < 0) return null;
		const line = lineAt(pos);
		if (
			line.length < 2 ||
			line[0] < 'a' ||
			line[0] > 'z' ||
			line[1] !== '=' ||
			(line[0] !== 's' && line[2] === ' ') ||
			(type && line[0] !== type)
		)
			return null;
		pos = end + 1;
		return line;
	};
	const has = (line: string, name: string) => line.startsWith(name, 2);
	const connection = (line: string): string | null => {
		const len = line.length;
		if (
			len < 4 ||
			line.charCodeAt(2) !== 73 ||
			line.charCodeAt(3) !== 78 ||
			(len > 4 && line.charCodeAt(4) !== 32)
		)
			return 'Failed to parse the connection data. The network type is not currently supported.';
		let i = 4;
		while (i < len && line.charCodeAt(i) === 32) i++;
		if (i >= len) return 'Failed to parse the address type.';
		while (i < len && line.charCodeAt(i) !== 32) i++;
		if (i >= len) return 'Failed to parse the address type.';
		while (i < len && line.charCodeAt(i) === 32) i++;
		let end = i;
		while (end < len && line.charCodeAt(end) !== 32) end++;
		const slash = line.indexOf('/', i);
		if (slash >= 0 && slash < end)
			return 'Failed to parse the connection data. Multicast is not currently supported.';
		return null;
	};
	interface Transport {
		ufrag: string;
		pwd: string;
		fingerprint: boolean;
		setup: string;
	}
	/** an attribute both levels have: what is wrong with it, null, or undefined when it is none of them */
	const transport = (
		line: string,
		into: Transport,
	): string | null | undefined => {
		const value = valueOf(line);
		const missing = (name: string) =>
			`Failed to get the value of attribute: ${name}`;
		if (has(line, 'ice-ufrag')) {
			if (value === null) return missing('ice-ufrag');
			into.ufrag = value;
		} else if (has(line, 'ice-pwd')) {
			if (value === null) return missing('ice-pwd');
			into.pwd = value;
		} else if (has(line, 'ice-options')) {
			if (value === null) return missing('ice-options');
		} else if (has(line, 'fingerprint')) {
			const sp = line.indexOf(' ', 2);
			if (sp < 0 || line.indexOf(' ', sp + 1) >= 0) return 'Expects 2 fields.';
			const digest = line.slice(sp + 1);
			const alg = valueOf(line.slice(2, sp)) ?? '';
			if (
				(!isDigest(alg) && !isDigest(alg.toLowerCase())) ||
				!FINGERPRINT_RE.test(digest)
			)
				return 'Failed to create fingerprint from the digest.';
			into.fingerprint = true;
		} else if (has(line, 'setup')) {
			if (value === null) return missing('setup');
			const role = canonicalRole(value);
			if (role === null) return 'Invalid attribute value.';
			into.setup = role;
		} else return undefined;
		return null;
	};

	if (next('v') === null) return failHere('Expect line: v=');
	let line = next('o');
	if (line === null) return failHere('Expect line: o=');
	let oSpaces = 0;
	for (let i = 2; i < line.length; i++) {
		if (line.charCodeAt(i) === 32) oSpaces++;
	}
	if (oSpaces !== 5) return { line, description: 'Expects 6 fields.' };
	if (next('s') === null) return failHere('Expect line: s=');
	for (const type of 'iuep') next(type);
	if ((line = next('c')) !== null) {
		const wrong = connection(line);
		if (wrong) return { line, description: wrong };
	}
	while (next('b') !== null);
	if (next('t') === null) return failHere('Expect line: t=');
	while (next('r') !== null);
	while (next('t') !== null) while (next('r') !== null);
	next('z');
	next('k');
	const session: Transport = {
		ufrag: '',
		pwd: '',
		fingerprint: false,
		setup: '',
	};
	const bundles: string[][] = [];
	while ((line = next('a')) !== null) {
		if (has(line, 'group')) {
			if (line.startsWith('a=group:BUNDLE ')) {
				const mids: string[] = [];
				let gp = 15;
				while (gp <= line.length) {
					const sp = line.indexOf(' ', gp);
					if (sp < 0) {
						mids.push(line.slice(gp));
						break;
					}
					mids.push(line.slice(gp, sp));
					gp = sp + 1;
				}
				bundles.push(mids);
			}
			continue;
		}
		if (has(line, 'fingerprint') && session.fingerprint)
			return {
				line,
				description:
					"Can't have multiple fingerprint attributes at the same level.",
			};
		const wrong = transport(line, session);
		if (wrong) return { line, description: wrong };
	}

	const sections: Section[] = [];
	while ((line = next('m')) !== null) {
		const fail = (description: string): ParseFailure => ({
			line: line!,
			description,
		});
		const sp0 = line.indexOf(' ', 2);
		const sp1 = sp0 >= 0 ? line.indexOf(' ', sp0 + 1) : -1;
		const sp2 = sp1 >= 0 ? line.indexOf(' ', sp1 + 1) : -1;
		if (sp2 < 0) return fail('Expects at least 4 fields.');
		const f0 = line.slice(2, sp0);
		const f1 = line.slice(sp0 + 1, sp1);
		const protocol = line.slice(sp1 + 1, sp2);
		const port = integer(f1);
		if (port === null || port < 0 || port > 65535)
			return fail('The port number is invalid');
		const at = protocol.indexOf('RTP/');
		const prev = at > 0 ? protocol.charCodeAt(at - 1) : 0;
		const rtp =
			protocol === '' ||
			at === 0 ||
			(at > 0 && !((prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122)));
		const sp3 = line.indexOf(' ', sp2 + 1);
		const f3 = sp3 < 0 ? line.slice(sp2 + 1) : line.slice(sp2 + 1, sp3);
		if (rtp) {
			let mp = sp2 + 1;
			while (mp <= line.length) {
				const sp = line.indexOf(' ', mp);
				const tok = sp < 0 ? line.slice(mp) : line.slice(mp, sp);
				if (integer(tok) === null) return fail(`Invalid value: ${tok}.`);
				if (sp < 0) break;
				mp = sp + 1;
			}
		}
		const media = f0 === 'audio' || f0 === 'video';
		if (media && !rtp) return fail('Unsupported protocol for media type');
		const data = f0 === 'application' && DTLS_SCTP_RE.test(protocol);
		// the old form names the port in the m= line and an a=sctpmap
		const sctpmap = integer(f3) !== null || f3 !== 'webrtc-datachannel';
		const section: Section & { bundleOnly: boolean } = {
			kind: data ? 'data' : media ? (f0 as 'audio') : 'unsupported',
			mid: '',
			rejected: false,
			rtp,
			mux: false,
			bundleOnly: false,
			ufrag: session.ufrag,
			pwd: session.pwd,
			fingerprint: session.fingerprint,
			setup: session.setup,
		};
		while (!(sdp[pos] === 'm' && sdp[pos + 1] === '=')) {
			const inner = next();
			if (inner === null) {
				if (pos >= sdp.length) break;
				return failHere('Invalid SDP line.');
			}
			const here = (description: string): ParseFailure => ({
				line: inner,
				description,
			});
			if (inner[0] === 'c') {
				const wrong = connection(inner);
				if (wrong) return here(wrong);
			}
			if (inner[0] !== 'a') continue;
			const value = valueOf(inner);
			if (has(inner, 'mid')) {
				if (value === null)
					return here('Failed to get the value of attribute: mid');
				section.mid = value;
			} else if (has(inner, 'bundle-only')) section.bundleOnly = true;
			else if (has(inner, 'candidate')) {
				const read = candidateLine(inner);
				if (typeof read !== 'string') return here(read.description);
			} else {
				const wrong = transport(inner, section);
				if (wrong) return here(wrong);
				if (wrong === null) continue;
				if (data && has(inner, 'sctp-port')) {
					if (sctpmap)
						return here("sctp-port attribute can't be used with sctpmap.");
					const read = integer(value ?? '');
					if (read === null || read < 0 || read > 65535)
						return here('Invalid sctp port value.');
				} else if (data && has(inner, 'max-message-size')) {
					if (integer(value ?? '') === null)
						return here('Invalid SCTP max message size.');
				} else if (rtp && has(inner, 'rtcp-mux')) section.mux = true;
			}
		}
		// a port of zero rejects the section, unless it is only bundled
		section.rejected =
			section.kind === 'unsupported' || (port === 0 && !section.bundleOnly);
		// one without a name, or with an empty one, is named by its position
		if (!section.mid) section.mid = String(sections.length);
		sections.push(section);
	}
	if (!sections.length && pos !== sdp.length)
		return failHere('Expects m line.');
	return { sections, bundles };
}

const iceRefusal = (section: Section): string | null => {
	const sized = (text: string, least: number) =>
		text.length >= least && text.length <= 256;
	if (!sized(section.ufrag, 4))
		return 'ICE ufrag must be between 4 and 256 characters long.';
	if (!sized(section.pwd, 22))
		return 'ICE pwd must be between 22 and 256 characters long.';
	if (!ICE_CHARS_RE.test(section.ufrag))
		return "ICE ufrag must contain only alphanumeric characters, '+', and '/'.";
	if (!ICE_CHARS_RE.test(section.pwd))
		return "ICE pwd must contain only alphanumeric characters, '+', and '/'.";
	return null;
};

/**
 * What WebRTC says to a parsed remote description once the signaling
 * state allows it (after "Failed to set remote <type> sdp: "), or null.
 * `local` and `remote` are the descriptions in force (pending over
 * current); an answer is read against `local`, the offer it answers.
 */
export function remoteRefusal(
	description: Description,
	offer: boolean,
	local: Description | null,
	remote: Description | null,
): string | null {
	const { sections, bundles } = description;
	const mids = new Set<string>();
	for (const { mid } of sections) {
		if (mid && mids.has(mid)) return `Duplicate a=mid value '${mid}'.`;
		mids.add(mid);
	}
	const group = (mid: string) => bundles.find((names) => names.includes(mid));
	/** a section with a transport of its own */
	const carries = (section: Section) => {
		const names = group(section.mid);
		return !section.rejected && (!names || names[0] === section.mid);
	};
	for (const section of sections)
		if (carries(section) && !section.fingerprint)
			return 'Called with SDP without DTLS fingerprint.';
	for (const section of sections)
		if (carries(section) && (!section.ufrag || !section.pwd))
			return 'Called with SDP without ice-ufrag and ice-pwd.';
	for (const section of sections)
		if (
			group(section.mid) &&
			!section.rejected &&
			section.rtp &&
			section.kind !== 'unsupported' &&
			!section.mux
		)
			return 'rtcp-mux must be enabled when BUNDLE is enabled.';
	const ordered = (existing: Description, other: Description | null) => {
		if (sections.length < existing.sections.length) return false;
		return existing.sections.every((known, index) => {
			const now = sections[index];
			const recycled =
				offer &&
				!now.rejected &&
				(known.rejected || other?.sections[index]?.rejected);
			return recycled || (now.mid === known.mid && now.kind === known.kind);
		});
	};
	if (!offer) {
		if (
			!local ||
			local.sections.length !== sections.length ||
			!ordered(local, null)
		)
			return "The order of m-lines in answer doesn't match order in offer. Rejecting answer.";
	} else {
		const current = local ?? remote;
		if (current && !ordered(current, local ? remote : null))
			return "The order of m-lines in subsequent offer doesn't match order from previous offer/answer.";
	}
	for (const names of bundles)
		for (const mid of names)
			if (!mids.has(mid))
				return `A BUNDLE group contains a MID='${mid}' matching no m= section.`;
	for (const section of sections) {
		if (!carries(section)) continue;
		const applying = `Failed to apply the description for m= section with mid='${section.mid}': `;
		if (section.rtp && section.kind !== 'unsupported' && !section.mux)
			return `The m= section with mid='${section.mid}' is invalid. RTCP-MUX is not enabled when it is required.`;
		const ice = iceRefusal(section);
		if (ice) return `${applying}Invalid ICE parameters: ${ice}`;
		if (!offer && section.setup !== 'active' && section.setup !== 'passive')
			return `${applying}Answerer must use either active or passive value for setup attribute.`;
	}
	return null;
}

// --- RTCRtpTransceiver.setCodecPreferences ---

/** a codec as a page names one, and as a capability is */
export type CodecWanted = CodecCapability;
/** a number or a string as V8 converts it, its TypeError a refusal */
const converted = <T>(convert: () => T): T => {
	try {
		return convert();
	} catch (error) {
		if (error instanceof TypeError) refuse(error.message);
		throw error;
	}
};

/**
 * The page's list as Blink converts it: each entry an RTCRtpCodec, its
 * members read in name order, `clockRate` and `mimeType` required (an
 * entry that is not an object is refused by its older name)
 */
export function codecList(value: unknown): CodecWanted[] {
	return sequence(value, (item) => {
		if (!isObject(item))
			refuse("The provided value is not of type 'RTCRtpCodecCapability'.");
		const read = reader(item as Record<string, unknown>, 'RTCRtpCodec');
		const required = <T>(name: string, value: T | undefined): T =>
			value === undefined
				? refuse(
						`Failed to read the '${name}' property from 'RTCRtpCodec': Required member is undefined.`,
					)
				: value;
		const text = (value: unknown) => converted(() => `${value as string}`);
		const channels = read('channels', (value) =>
			converted(() => (+(value as number) & 0xffff) >>> 0),
		);
		const clockRate = required(
			'clockRate',
			read('clockRate', (value) => converted(() => +(value as number) >>> 0)),
		);
		const mimeType = required('mimeType', read('mimeType', text));
		const sdpFmtpLine = read('sdpFmtpLine', text);
		const out: CodecCapability = { clockRate, mimeType };
		if (channels !== undefined) out.channels = channels;
		if (sdpFmtpLine !== undefined) out.sdpFmtpLine = sdpFmtpLine;
		return out;
	});
}

/** a format line's parameters as Blink reads them, or null where it gives up */
function fmtpParameters(line: string): Map<string, string> | null {
	const parameters = new Map<string, string>();
	// a line with no `=` at all is one parameter without a name
	if (!line.includes('=')) return parameters.set('', line);
	let start = 0;
	while (start <= line.length) {
		const semi = line.indexOf(';', start);
		const end = semi < 0 ? line.length : semi;
		if (end > start) {
			const at = line.indexOf('=', start);
			if (at < 0 || at >= end) return null;
			const name = line.slice(start, at);
			if (!parameters.has(name)) parameters.set(name, line.slice(at + 1, end));
		}
		if (semi < 0) break;
		start = semi + 1;
	}
	return parameters;
}

const INVALID_CODEC = 'Invalid codec';
/** what WebRTC will not take alone */
const isNotAloneCodec = (name: string): boolean =>
	name === 'rtx' ||
	name === 'red' ||
	name === 'ulpfec' ||
	name === 'flexfec-03' ||
	name === 'cn';

/**
 * The checks of setCodecPreferences, in the browser's order: Blink's of
 * each entry's media type and format line (Chrome 152 takes the type in
 * lower case only: `legacy`), then WebRTC's of the list against the
 * transceiver's `capabilities` (what the browser sends and receives of its
 * kind). The capabilities the list names, in its order; an empty list
 * puts the browser's own back.
 */
export function codecPreferences(
	list: CodecWanted[],
	kind: string,
	capabilities: CodecWanted[],
	legacy: boolean,
): CodecWanted[] {
	const parsed = list.map((codec) => {
		const mime = codec.mimeType;
		let slash: number;
		let typed: string;
		if (
			mime.length > 5 &&
			mime.charCodeAt(5) === 47 &&
			(mime.startsWith('audio/') || mime.startsWith('video/'))
		) {
			slash = 5;
			typed = mime.startsWith('audio/') ? 'audio' : 'video';
		} else {
			slash = mime.indexOf('/');
			if (slash < 0) refuse(INVALID_CODEC, 'InvalidModificationError');
			const type = mime.slice(0, slash);
			typed = legacy ? type : type.toLowerCase();
			if (typed !== 'audio' && typed !== 'video')
				refuse(INVALID_CODEC, 'InvalidModificationError');
		}
		const parameters =
			codec.sdpFmtpLine === undefined
				? null
				: fmtpParameters(codec.sdpFmtpLine);
		if (codec.sdpFmtpLine !== undefined && !parameters)
			refuse(INVALID_CODEC, 'InvalidModificationError');
		const subLen = mime.length - slash - 1;
		let name = '';
		if (subLen === 3) {
			const c0 = mime.charCodeAt(slash + 1) | 32;
			const c1 = mime.charCodeAt(slash + 2) | 32;
			const c2 = mime.charCodeAt(slash + 3) | 32;
			if (c0 === 118 && c1 === 112) {
				if (c2 === 56) name = 'vp8';
				else if (c2 === 57) name = 'vp9';
			} else if (c0 === 97 && c1 === 118 && c2 === 49) name = 'av1';
			else if (c0 === 114 && c1 === 116 && c2 === 120) name = 'rtx';
			else if (c0 === 114 && c1 === 101 && c2 === 100) name = 'red';
		} else if (subLen === 4) {
			const c0 = mime.charCodeAt(slash + 1) | 32;
			const c1 = mime.charCodeAt(slash + 2) | 32;
			const c2 = mime.charCodeAt(slash + 3) | 32;
			const c3 = mime.charCodeAt(slash + 4) | 32;
			if (c0 === 111 && c1 === 112 && c2 === 117 && c3 === 115) name = 'opus';
			else if (c0 === 104 && c1 === 50 && c2 === 54 && c3 === 52) name = 'h264';
			else if (c0 === 112 && c1 === 99 && c2 === 109) {
				if (c3 === 117) name = 'pcmu';
				else if (c3 === 97) name = 'pcma';
			}
		}
		if (!name) name = mime.slice(slash + 1).toLowerCase();
		return {
			kind: typed,
			name,
			codec,
			parameters,
		};
	});
	if (!parsed.length) return [];
	if (parsed.every((entry) => isNotAloneCodec(entry.name)))
		refuse(
			'Invalid codec preferences: codec list must have a non RTX, RED, FEC or Comfort Noise entry.',
			'InvalidModificationError',
		);
	const same = (
		a: Map<string, string> | null,
		b: Map<string, string> | null,
	) => {
		const aSize = a ? a.size : 0;
		const bSize = b ? b.size : 0;
		if (aSize !== bSize) return false;
		if (aSize === 0) return true;
		for (const [k, v] of a!) if (b!.get(k) !== v) return false;
		return true;
	};
	return parsed.map((entry) => {
		if (entry.kind !== kind)
			refuse(
				'Invalid codec preferences: Missing codec from codec capabilities.',
				'InvalidModificationError',
			);
		const found = capabilities.find((capability) => {
			const mime = capability.mimeType;
			const start = mime.indexOf('/') + 1;
			const expected = entry.name;
			if (mime.length - start !== expected.length) return false;
			for (let i = 0; i < expected.length; i++) {
				const c = mime.charCodeAt(start + i);
				const e = expected.charCodeAt(i);
				if (c !== e && (c >= 65 && c <= 90 ? c + 32 : c) !== e) return false;
			}
			return (
				capability.clockRate === entry.codec.clockRate &&
				capability.channels === entry.codec.channels &&
				// what retransmission and redundancy name is a payload: not compared
				(entry.name === 'rtx' ||
					entry.name === 'red' ||
					same(
						capability.sdpFmtpLine !== undefined
							? fmtpParameters(capability.sdpFmtpLine)
							: null,
						entry.parameters,
					))
			);
		});
		if (!found)
			refuse(
				'Invalid codec preferences: Missing codec from codec capabilities.',
				'InvalidModificationError',
			);
		return found!;
	});
}
