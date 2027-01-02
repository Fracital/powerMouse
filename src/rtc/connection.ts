// A document's WebRTC connections as the worker runs them
// (docs/webrtc-over-wisp.md): the stack (rust/rtc, str0m in wasm, sans-IO)
// driven with records in, records out and a timer, the streams every packet
// travels on, and the page's RTCPeerConnection stand-in answered over a
// port per connection. Nothing here opens a socket: the only network is
// the opener the worker hands in, which carries wisp streams.
import { encodeBase64 as base64 } from '../base64';
import { storeName } from '../profile';
import { WEBRTC_CHANNEL } from '../transport/messages';
import { compileModule, type ModuleSource } from '../wasm/module';
import { peerAbort } from './abort';
import { AudioReceiver, AudioSender } from './audio';
import { hex, type Certificate } from './certificate';
import { parseParameters, parsePayloads, type Formats } from './formats';
import type {
	CandidateInit,
	ChannelOptions,
	CodecCapability,
	CodecStats,
	ConnectionConfig,
	Direction,
	MediaSection,
	MediaStats,
	Negotiated,
	Request,
	StatsReply,
	TransformFrame,
	WorkerEvent,
	WorkerMessage,
} from './protocol';
import {
	ABSENT,
	decodeChannelData,
	decodeMediaData,
	decodeText,
	decodeTransmit,
	encodeChannelSend,
	encodeDatagram,
	encodeFrame,
	encodeText,
	FLAG_KEYFRAME,
	IN_CHANNEL_SEND,
	IN_CONTROL,
	IN_DATAGRAM,
	IN_MEDIA_WRITE,
	OUT_CHANNEL_DATA,
	OUT_EVENT,
	OUT_MEDIA_DATA,
	OUT_RESULT,
	OUT_TIMEOUT,
	OUT_TRANSMIT,
	text,
	type Frame,
	type StackExports,
} from './records';
import {
	all,
	candidateFields,
	candidateLine,
	first,
	isAddress,
	MidNames,
	offerForStack,
	parseSdp,
	rejects,
	renderChrome,
	stripCandidates,
	withGroup,
	type Media,
	type ParsedSdp,
	type SectionStyle,
} from './sdp';
import { TransportStats } from './stats';
import {
	bindingRequest,
	isAnswerTo,
	joinAddress,
	reflexiveOf,
	splitAddress,
	STUN_GIVE_UP_MS,
	STUN_SCHEDULE_MS,
} from './stun';
import { TurnAllocation } from './turn';
import { MIN_BITRATE, VideoReceiver, VideoSender } from './video';
import { wasiImports } from './wasi';

const UFRAG_RE = / ufrag \S+/;
const EMPTY_PAUSED = new Set<string>();

let audioDbLut: Float64Array | undefined;

function audioLevelFromDb(level: number): number {
	if (level >= 127) return 0;
	if (level >= 0 && (level | 0) === level) {
		if (!audioDbLut) {
			const lut = new Float64Array(128);
			for (let i = 0; i < 127; i++) lut[i] = 10 ** (-i / 20);
			audioDbLut = lut;
		}
		return audioDbLut[level];
	}
	return 10 ** (-level / 20);
}

/** what opens a wisp stream: the document's transport (StreamTransport.stream) */
export interface StreamOpener {
	stream(
		kind: 'udp' | 'tcp',
		host: string,
		port: number,
		tls?: boolean,
	): Promise<MessagePort>;
}

/** the stack's module, instantiated with the worker's clock and randomness */
export async function loadStack(
	source: ModuleSource,
	base?: string,
): Promise<Stack> {
	const module = await compileModule(source, base);
	let exports: StackExports | null = null;
	const instance = await WebAssembly.instantiate(
		module,
		wasiImports(() => exports!.memory),
	);
	exports = instance.exports as unknown as StackExports;
	return new Stack(instance);
}

/**
 * Consent freshness as Chrome keeps it (RFC 7675; 157, measured with a far
 * end that vanished): this long after the first check on the selected pair
 * that goes unanswered the pair is not writable, and the connection reads
 * disconnected and sends nothing but checks; this long it is given up, the
 * connection reads failed (iceConnectionState stays disconnected) and
 * sends nothing at all until the peer checks it again or ICE restarts
 */
const CONSENT_LOST_MS = 5000;
const CONSENT_EXPIRED_MS = 15000;
/** Chrome's gathering, its TCP step included, when no server keeps it longer */
const GATHER_STEPS_MS = 120;
/** how long a closed connection's stack is driven on, to say goodbye */
const CLOSE_LINGER_MS = 500;
/** how many datagrams wait for a stream that is opening */
const OPENING_QUEUE = 64;
/** the address family the stack sees its own socket at (TEST-NET-2: never routed, never a page's) */
const LOCAL_NET = '198.51.100.';
/** the addresses that stand for other documents' .local names (TEST-NET-3) */
const BRIDGE_NET = '203.0.113.';
const HEX_BYTES: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_BYTES[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

function uuid(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	return (
		HEX_BYTES[bytes[0]] +
		HEX_BYTES[bytes[1]] +
		HEX_BYTES[bytes[2]] +
		HEX_BYTES[bytes[3]] +
		'-' +
		HEX_BYTES[bytes[4]] +
		HEX_BYTES[bytes[5]] +
		'-' +
		HEX_BYTES[bytes[6]] +
		HEX_BYTES[bytes[7]] +
		'-' +
		HEX_BYTES[bytes[8]] +
		HEX_BYTES[bytes[9]] +
		'-' +
		HEX_BYTES[bytes[10]] +
		HEX_BYTES[bytes[11]] +
		HEX_BYTES[bytes[12]] +
		HEX_BYTES[bytes[13]] +
		HEX_BYTES[bytes[14]] +
		HEX_BYTES[bytes[15]]
	);
}

/** a bridge message between two documents' workers (BroadcastChannel, same proxy origin) */
interface BridgeMessage {
	to: string;
	from: string;
	fromPort: number;
	data: ArrayBuffer;
}

// --- the stack ---

export class Stack {
	#exports: StackExports;
	#memBuf: ArrayBufferLike | null = null;
	#memU8: Uint8Array | null = null;
	constructor(instance: WebAssembly.Instance) {
		this.#exports = instance.exports as unknown as StackExports;
		this.#exports._initialize?.();
	}
	#mem(): Uint8Array {
		const buf = this.#exports.memory.buffer;
		if (buf !== this.#memBuf || !this.#memU8) {
			this.#memBuf = buf;
			this.#memU8 = new Uint8Array(buf);
		}
		return this.#memU8;
	}
	#give(bytes: Uint8Array): [number, number] {
		const ptr = this.#exports.a(bytes.length);
		this.#mem().set(bytes, ptr);
		return [ptr, bytes.length];
	}
	create(config: Record<string, string | number>): number {
		const [ptr, len] = this.#give(encodeText(config));
		return this.#exports.c(ptr, len);
	}
	input(id: number, kind: number, bytes: Uint8Array): number {
		const [ptr, len] = this.#give(bytes);
		return this.#exports.i(id, kind, ptr, len);
	}
	tick(id: number): number {
		return this.#exports.t(id);
	}
	/** the next output record, copied out; null when there is none */
	output(id: number): Uint8Array | null {
		return this.#scratch(this.#exports.o(id));
	}
	/** the copy an Opus packet carries of the one before (in-band FEC), as a packet of its own; null for none */
	copyOf(packet: Uint8Array): Uint8Array | null {
		const g = this.#give(packet);
		return this.#scratch(this.#exports.l(g[0], g[1]));
	}
	#scratch(len: number): Uint8Array | null {
		if (!len) return null;
		const ptr = this.#exports.p();
		return new Uint8Array(this.#exports.memory.buffer, ptr, len).slice();
	}
	destroy(id: number) {
		this.#exports.d(id);
	}
}

// --- streams ---

interface Stream {
	send(bytes: Uint8Array): void;
	close(): void;
}

/** a wisp stream on a transport port, with a queue while it opens */
class WispStream implements Stream {
	#port: MessagePort | null = null;
	#queue: Uint8Array[] = [];
	#closed = false;
	constructor(
		opening: Promise<MessagePort>,
		onData: (bytes: Uint8Array) => void,
		onClose: (reason?: string) => void,
		onOpen?: () => void,
	) {
		opening.then(
			(port) => {
				if (this.#closed) {
					try {
						port.postMessage({ type: 'close' });
					} catch {
						// port already closed
					}
					port.close();
					return;
				}
				this.#port = port;
				onOpen?.();
				port.onmessage = ({ data }) => {
					if (data?.type === 'data') onData(new Uint8Array(data.data));
					else if (data?.type === 'close') {
						this.#closed = true;
						onClose(data.reason);
					}
				};
				port.start();
				for (const bytes of this.#queue.splice(0)) this.send(bytes);
			},
			(error) => {
				this.#closed = true;
				onClose(String((error as Error)?.message || error));
			},
		);
	}
	send(bytes: Uint8Array) {
		if (this.#closed) return;
		if (!this.#port) {
			if (this.#queue.length < OPENING_QUEUE) this.#queue.push(bytes.slice());
			return;
		}
		const copy = bytes.slice();
		try {
			this.#port.postMessage({ type: 'data', data: copy.buffer }, [
				copy.buffer,
			]);
		} catch {
			// port closed while packet was queued
		}
	}
	close() {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#port) {
			try {
				this.#port.postMessage({ type: 'close' });
			} catch {
				// port already closed
			}
			this.#port.close();
		}
	}
}

// --- a connection ---

interface Channel {
	options: ChannelOptions;
	open: boolean;
	/** the page has sent on it: its buffered amount is the page's own */
	sent?: boolean;
}

/** a media section: the page's transceiver, the stack's section and what carries its frames */
interface MediaState {
	/** the page's number for it (protocol.ts, MediaSection) */
	handle: number;
	/** the stack's */
	index: number;
	kind: 'audio' | 'video';
	/** as the page reads it */
	mid: string | null;
	/** what the page's transceiver wants: every offer of this side states it */
	wanted: Direction;
	/** what the section negotiated; null before it has */
	direction: Direction | null;
	/** what the answer this side made says of it, until that answer is set */
	answer: Direction | null;
	/** the streams and the name of what it sends, as `a=msid` states them */
	streams: string[];
	track: string;
	/** the page made it with addTrack: a section the peer offers may take it */
	byTrack: boolean;
	/** a description of this side has had it send: its sender stays named */
	everSent: boolean;
	stopped: boolean;
	/** the page turned the sender's encoding off (setParameters) */
	paused: boolean;
	/** the header extensions it last agreed on, by URI; null before it has */
	exts: Set<string> | null;
	/** the page's codec preferences (setCodecPreferences); empty for the browser's own */
	codecs: CodecCapability[];
	legacyCodecs: boolean;
	/** the answer this side made rejects it: nothing it prefers was offered */
	rejected: boolean;
	/** the simulcast layers it sends, by rid; none without simulcast */
	rids: string[];
	/**
	 * The page made it with simulcast layers or a scalabilityMode of more
	 * than one layer: its offers have the dependency descriptor (Chrome
	 * 157 offers it for no other)
	 */
	layered: boolean;
	/** the layers the page has turned off (setParameters), which an offer marks paused */
	ridsOff: Set<string>;
	/** the layers the peer's description did not take, which an offer marks paused too */
	ridsDeclined: Set<string>;
	sender: AudioSender | VideoSender | null;
	receiver: AudioReceiver | VideoReceiver | null;
	/**
	 * Where the frames go, the sender's and the receiver's: the port to
	 * the worker of the page's encoded transform (RTCRtpScriptTransform),
	 * or else the one to its createEncodedStreams() streams
	 */
	sendTransform: MessagePort | null;
	receiveTransform: MessagePort | null;
	/** the two, each kept while the other is given and taken away */
	ports: {
		send: { script: MessagePort | null; streams: MessagePort | null };
		receive: { script: MessagePort | null; streams: MessagePort | null };
	};
	/** the section's streams as its transforms' frames name them, and when they were asked */
	ssrcs: { tx?: number; rx?: number; at: number } | null;
}

const sends = (direction: Direction) =>
	direction === 'sendrecv' || direction === 'sendonly';
const receives = (direction: Direction) =>
	direction === 'sendrecv' || direction === 'recvonly';
const directionOf = (send: boolean, receive: boolean): Direction =>
	send
		? receive
			? 'sendrecv'
			: 'sendonly'
		: receive
			? 'recvonly'
			: 'inactive';
const midOf = (parsed: ParsedSdp | null | undefined, mid: string | null) =>
	mid === null
		? undefined
		: parsed?.medias.find((media) => first(media.attributes, 'mid') === mid);
/** the URIs of a section's header extensions */
const extensionsOf = (media: Media): Set<string> => {
	const uris = new Set<string>();
	for (const value of all(media.attributes, 'extmap')) {
		const s1 = value.indexOf(' ');
		if (s1 === -1) continue;
		const s2 = value.indexOf(' ', s1 + 1);
		uris.add(s2 === -1 ? value.slice(s1 + 1) : value.slice(s1 + 1, s2));
	}
	return uris;
};
const BASE64 =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** what a description says of a section's direction and of what it sends */
function remoteOf(media: Media): NonNullable<MediaSection['remote']> {
	let direction: Direction = 'sendrecv';
	const attrs = media.attributes;
	for (let i = 0; i < attrs.length; i++) {
		const name = attrs[i][0];
		if (
			name.length === 8 &&
			(name === 'sendrecv' ||
				name === 'sendonly' ||
				name === 'recvonly' ||
				name === 'inactive')
		)
			direction = name;
	}
	const streams: string[] = [];
	let track: string | null = null;
	// `a=msid:<stream> <track>`, one line a stream; an older peer says it
	// on its `a=ssrc` lines
	const ids = all(attrs, 'msid');
	if (!ids.length) {
		for (let i = 0; i < attrs.length; i++) {
			const entry = attrs[i];
			if (entry[0] === 'ssrc' && entry[1] !== null) {
				const at = entry[1].indexOf(' msid:');
				if (at !== -1) {
					ids.push(entry[1].slice(at + 6));
					break;
				}
			}
		}
	}
	for (const value of ids) {
		const sp = value.indexOf(' ');
		const stream = sp === -1 ? value : value.slice(0, sp);
		const sp2 = sp === -1 ? -1 : value.indexOf(' ', sp + 1);
		const id =
			sp === -1
				? undefined
				: sp2 === -1
					? value.slice(sp + 1)
					: value.slice(sp + 1, sp2);
		if (stream && stream !== '-' && !streams.includes(stream))
			streams.push(stream);
		if (id) track = id;
	}
	return { direction, streams, track };
}

/** the simulcast layers a description's section receives (`a=simulcast:recv q;~h`), by rid */
function layersOf(media: Media): string[] {
	const value = first(media.attributes, 'simulcast');
	if (!value) return [];
	const len = value.length;
	let pos = 0;
	let foundRecv = false;
	while (pos < len) {
		while (pos < len && value.charCodeAt(pos) <= 32) pos++;
		if (pos >= len) break;
		const wStart = pos;
		while (pos < len && value.charCodeAt(pos) > 32) pos++;
		if (foundRecv) {
			const out: string[] = [];
			let tStart = wStart;
			for (let k = wStart; k <= pos; k++) {
				const c = k < pos ? value.charCodeAt(k) : 59;
				if (c === 59 || c === 44) {
					if (k > tStart && value.charCodeAt(tStart) !== 126) {
						out.push(value.slice(tStart, k));
					}
					tStart = k + 1;
				}
			}
			return out;
		}
		if (pos - wStart === 4 && value.startsWith('recv', wStart)) {
			foundRecv = true;
		}
	}
	return [];
}

/** something that gathers a candidate: a Binding request, a TURN allocation */
interface Gatherer {
	done: boolean;
	stop(): void;
	/**
	 * The connection is up and gathering over: what it finds is never shown,
	 * but it runs its course on the wire, as Chrome's ports do
	 */
	quiet(): void;
}

/** an ICE server URL of the page's, as the worker asks it */
interface Server {
	url: string;
	relay: boolean;
	transport: 'udp' | 'tcp';
	tls: boolean;
	host: string;
	port: number;
	username: string;
	credential: string;
}

/** a server's URL as a candidate that came from it tells it */
const serverUrl = (server: Server) =>
	`${server.relay ? (server.tls ? 'turns' : 'turn') : 'stun'}:${joinAddress(server.host, server.port)}${server.relay ? `?transport=${server.transport}` : ''}`;

function hexNibble(code: number): number {
	return code <= 57 ? code - 48 : (code | 32) - 87;
}

function parseServers(config: ConnectionConfig): Server[] {
	const servers: Server[] = [];
	for (const server of config.iceServers)
		for (const url of server.urls) {
			const colon = url.indexOf(':');
			if (colon === -1) continue;
			const scheme = url.slice(0, colon);
			if (
				scheme !== 'stun' &&
				scheme !== 'stuns' &&
				scheme !== 'turn' &&
				scheme !== 'turns'
			)
				continue;
			const q = url.indexOf('?', colon + 1);
			let host = q === -1 ? url.slice(colon + 1) : url.slice(colon + 1, q);
			if (!host) continue;
			const query = q === -1 ? '' : url.slice(q + 1);
			const tls = scheme === 'turns' || scheme === 'stuns';
			let port = tls ? 5349 : 3478;
			const at = host.lastIndexOf(':');
			if (at !== -1 && !host.endsWith(']')) {
				port = Number(host.slice(at + 1)) || port;
				host = host.slice(0, at);
			}
			if (host.startsWith('[')) host = host.slice(1, -1);
			const relay = scheme.startsWith('turn');
			servers.push({
				url,
				relay,
				transport:
					tls || (relay && /(?:^|&)transport=tcp(?:&|$)/.test(query))
						? 'tcp'
						: 'udp',
				tls,
				host,
				port,
				username: server.username ?? '',
				credential: server.credential ?? '',
			});
		}
	return servers;
}

/** Chrome's candidate priorities: type preference 126 and 100 */
const CANDIDATE_PRIORITY = {
	host: '2113937151',
	srflx: '1677729535',
};

/**
 * A relay candidate's priority as Chrome gives it (152 and 156, measured):
 * type preference 3 for a UDP relay, 1 over TCP, 0 over TLS; the local
 * preference 31 for the last TURN URL of the configuration and one more
 * for each before it
 */
function relayPriority(server: Server, servers: Server[]): string {
	let after = 0;
	for (let i = servers.length - 1; i >= 0; i--) {
		const one = servers[i];
		if (!one.relay) continue;
		if (one === server) break;
		after++;
	}
	const local = 31 + after;
	const type = server.tls ? 0 : server.transport === 'tcp' ? 1 : 3;
	return String(type * 2 ** 24 + local * 2 ** 8 + 255);
}

/** how long a TCP or TLS connection to a TURN server may take to come up (Chrome: 30 s for TLS, measured) */
const CONNECT_MS = 30000;

/** the estimate a connection starts from (WebRTC's kDefaultStartBitrateBps) */
const START_BITRATE = 300000;
/** what a sound being sent is taken to need of the estimate */
const AUDIO_SHARE = 40000;

export class Connection {
	#stack: Stack;
	#id: number;
	#port: MessagePort;
	#opener: StreamOpener;
	#config: ConnectionConfig;
	#certificate: Certificate;
	/** the stack's own address: every stream is a pair of this and a remote */
	#local: string;
	#localPort: number;
	/** its TCP candidate's, which connects out (port 9, as Chrome writes one) */
	#tcpLocal: string;
	/** the mDNS-style name the page sees for the host candidate */
	#name: string;
	#streams = new Map<string, Stream>();
	/**
	 * The remotes the agent has a pair with (`proto/host:port`, as the
	 * stack last said), and the one it sends DTLS and media to: a stream
	 * to any other is closed
	 */
	#live = new Set<string>();
	#sendPath: string | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#channels = new Map<number, Channel>();
	/** the media sections, by the stack's index and by the page's handle */
	#medias = new Map<number, MediaState>();
	#handles = new Map<number, MediaState>();
	/** the handle of the next section the peer offers first */
	#nextHandle = -1;
	/** sections whose negotiated state the stack changed, to be read again */
	#stale = new Set<number>();
	/** this browser's own offer: the shape of the media sections the page reads */
	#template: ParsedSdp | null;
	/** the name the descriptions list every source under, as Chrome makes one a connection */
	#cname = '';
	/** how the sections of the last local description are written, and the offer it answers */
	#styles = new Map<string, SectionStyle>();
	#answers: ParsedSdp | null = null;
	/** the last local description is an offer */
	#offered = false;
	/** the peer's description, as the page set it last */
	#remote: ParsedSdp | null = null;
	#draining = 0;
	#ufrag = '';
	/** ICE restarts so far: the generation of the candidates gathered now */
	#generation = 0;
	#pwd = '';
	#fingerprint: string;
	#sessionId: string;
	#version = 1;
	#mids = new MidNames();
	#lastLocal: ParsedSdp | null = null;
	#pendingAnswer: ParsedSdp | null = null;
	/** `candidate:...` values shown to the page, in order */
	#shown: string[] = [];
	#gathering: RTCIceGatheringState = 'new';
	#gatherers: Gatherer[] = [];
	/**
	 * The errors of TURN servers over TCP, which Chrome tells as gathering
	 * ends, however early the connection failed (152 and 156, measured:
	 * one refused at once is told with the last server's timeout, 40 s
	 * later); 156 tells those of servers over TLS so too, 152 as they come,
	 * and both those over UDP as they come
	 */
	#lateErrors: (() => void)[] = [];
	/** the TURN allocations, by the relayed address the stack sends from */
	#relays = new Map<string, TurnAllocation>();
	/**
	 * Remotes whose stream was refused or lost. One over UDP is asked
	 * again by the agent's next check of it, as Chrome's next check goes
	 * out to a port that refused the last (157, measured: a closed port
	 * is checked as a silent one, 25 times in 15 s beside a working pair,
	 * every 62.5 ms alone, and then given up); what is not a check waits
	 * for that. One over TCP is not, as Chrome gives up a TCP connection
	 * that fails, while the agent pairs with it.
	 */
	#refused = new Set<string>();
	#iceState: RTCIceConnectionState = 'new';
	#connectionState: RTCPeerConnectionState = 'new';
	#connected = false;
	/** the selected pair's consent: 0 fresh, 1 lost (disconnected), 2 expired (failed) */
	#consent = 0;
	#consentDue = 0;
	#consentTimer: ReturnType<typeof setTimeout> | undefined;
	/**
	 * When the peer closed its end, its consent's first unanswered check: it
	 * counts from then whatever comes after. A check the peer answered on
	 * its way out (its agent can answer a moment after its abort, longer on
	 * a busy machine), or a last packet on another pair, cleared the clock,
	 * and with no checks after the close to start it again the connection
	 * read connected for good
	 */
	#peerGone: number | null = null;
	/** the stack's bandwidth estimate, and what it was last told the encoders want */
	#estimate = START_BITRATE;
	#told = '';
	#allocating = false;
	#closed = false;
	/** the stack is gone too (a moment after the close: see close()) */
	#ended = false;
	#remoteSet = false;
	/**
	 * Remote candidates the page added before any local description: the
	 * browser checks none until it has one, so they wait for it
	 */
	#localSet = false;
	#heldRemotes: string[] = [];
	/** what the stack was given of each remote candidate, by its address */
	#remoteLines = new Map<string, string>();
	#heldIce: RTCIceConnectionState | null = null;
	/** the next offer restarts ICE (restartIce, or createOffer's iceRestart) */
	#restart = false;
	/** .local names of other documents and the addresses that stand for them here */
	#bridgeNames = new Map<string, string>();
	#bridgeAddresses = new Map<string, string>();
	#bridge: BroadcastChannel | null = null;
	/** what getStats() tells of the candidates, the pairs and the handshake */
	#stats = new TransportStats(
		(pair) => this.#event({ ev: 'pair', ...pair }),
		() => {
			if (!this.#checkingHeld) return;
			this.#checkingHeld = false;
			this.#checking();
		},
	);
	/** the agent is checking, but no pair has formed yet */
	#checkingHeld = false;
	#remoteUfrag = '';

	constructor(
		stack: Stack,
		port: MessagePort,
		opener: StreamOpener,
		config: ConnectionConfig,
		certificate: Certificate,
		formats: Formats | null = null,
		template: ParsedSdp | null = null,
	) {
		this.#stack = stack;
		this.#port = port;
		this.#opener = opener;
		this.#config = config;
		this.#certificate = certificate;
		this.#fingerprint = certificate.fingerprint;
		this.#template = template;
		for (const byte of crypto.getRandomValues(new Uint8Array(16)))
			this.#cname += BASE64[byte & 63];
		const octets = crypto.getRandomValues(new Uint8Array(2));
		this.#localPort = 49152 + (octets[1] << 6) + (octets[0] & 63);
		this.#local = `${LOCAL_NET}${1 + (octets[0] % 250)}:${this.#localPort}`;
		this.#tcpLocal = `${LOCAL_NET}${1 + (octets[0] % 250)}:9`;
		this.#name = `${uuid()}.local`;
		this.#sessionId = String(
			BigInt.asUintN(63, crypto.getRandomValues(new BigUint64Array(1))[0]),
		);
		const base: {
			cert: string;
			key: string;
			bwe: number;
			local?: string;
		} = {
			cert: hex(certificate.certificate),
			key: hex(certificate.privateKey),
			// send-side bandwidth estimation from Chrome's start bitrate,
			// which the video encoders follow
			bwe: START_BITRATE,
		};
		// relay only: the stack has no socket of its own to send from
		if (config.iceTransportPolicy !== 'relay') base.local = this.#local;
		// with the browser's own codecs and header extensions; a list the
		// stack cannot read leaves it with its own
		this.#id = stack.create({ ...base, ...formats });
		if (this.#id < 0 && formats) this.#id = stack.create(base);
		if (this.#id < 0)
			throw new Error('the WebRTC stack refused the connection');
		const creds = this.#control({ op: 'creds' });
		this.#ufrag = creds.ufrag ?? '';
		this.#pwd = creds.pass ?? '';
		this.#fingerprint = creds.fingerprint ?? certificate.fingerprint;
		port.onmessage = ({ data }: MessageEvent<Request>) => this.#request(data);
		port.start();
	}

	#post(message: WorkerMessage, transfer: Transferable[] = []) {
		try {
			this.#port.postMessage(message, transfer);
		} catch {
			// page port closed
		}
	}
	#event(event: WorkerEvent, transfer: Transferable[] = []) {
		if (!this.#closed) this.#post(event, transfer);
	}

	/** a control call: the stack answers with a result record at once */
	#control(fields: Record<string, string | number>): Record<string, string> {
		this.#stack.input(this.#id, IN_CONTROL, encodeText(fields));
		return this.#drain(true) ?? {};
	}

	/**
	 * Move every output record of the stack where it goes; with
	 * `wantResult`, the result record is returned instead of dropped.
	 */
	#drain(wantResult = false): Record<string, string> | null {
		let result: Record<string, string> | null = null;
		this.#draining++;
		for (;;) {
			const record = this.#stack.output(this.#id);
			if (!record) break;
			const tag = record[0];
			const payload = record.subarray(1);
			if (tag === OUT_TRANSMIT) this.#transmit(payload);
			else if (tag === OUT_EVENT) this.#stackEvent(decodeText(payload));
			else if (tag === OUT_CHANNEL_DATA) {
				const { channel, binary, payload: bytes } = decodeChannelData(payload);
				if (binary) {
					const copy = bytes.slice();
					this.#event(
						{ ev: 'channelMessage', channel, data: copy.buffer, binary: true },
						[copy.buffer],
					);
				} else
					this.#event({
						ev: 'channelMessage',
						channel,
						data: text.decode(bytes),
						binary: false,
					});
			} else if (tag === OUT_TIMEOUT) {
				this.#schedule(
					((payload[0] << 24) |
						(payload[1] << 16) |
						(payload[2] << 8) |
						payload[3]) >>>
						0,
				);
			} else if (tag === OUT_MEDIA_DATA) {
				const frame = decodeMediaData(payload);
				const state = this.#medias.get(frame.media);
				const port = state?.receiveTransform;
				if (state && port) {
					// (the payload is a view of the record)
					frame.payload = frame.payload.slice();
					queueMicrotask(() =>
						this.#transform(state, 'receive', port, frame, 0),
					);
				} else state?.receiver?.frame(frame);
			} else if (tag === OUT_RESULT && wantResult) result = decodeText(payload);
		}
		// what a section negotiated is asked of the stack once its records
		// are all read: a control call in the middle would take the result
		// another is waiting for
		if (!--this.#draining && this.#stale.size) {
			const stale = [...this.#stale];
			this.#stale.clear();
			for (const index of stale) this.#negotiated(index);
		}
		return result;
	}

	// --- media ---

	#addMedia(
		index: number,
		kind: 'audio' | 'video',
		handle: number,
		wanted: Direction,
		streams: string[] = [],
		track = uuid(),
		byTrack = false,
	) {
		const state: MediaState = {
			handle,
			index,
			kind,
			mid: null,
			wanted,
			direction: null,
			answer: null,
			streams,
			track,
			byTrack,
			everSent: false,
			stopped: false,
			paused: false,
			codecs: [],
			legacyCodecs: false,
			rejected: false,
			exts: null,
			rids: [],
			ridsOff: new Set(),
			ridsDeclined: new Set(),
			sender: null,
			receiver: null,
			sendTransform: null,
			receiveTransform: null,
			ports: {
				send: { script: null, streams: null },
				receive: { script: null, streams: null },
			},
			ssrcs: null,
			layered: false,
		};
		if (kind === 'audio') {
			state.sender = new AudioSender(index, this.#writeFrame);
			state.receiver = new AudioReceiver((packet) =>
				this.#stack.copyOf(packet),
			);
		} else {
			state.sender = new VideoSender(index, this.#writeFrame);
			const receiver = new VideoReceiver();
			// asked once the stack's records are all read: a control call
			// in the middle of them would take a result another waits for
			receiver.onKeyframe = () =>
				queueMicrotask(() => this.#askKeyframe(state));
			state.receiver = receiver;
		}
		state.receiver.onStart = () => this.#event({ ev: 'unmute', handle });
		this.#medias.set(index, state);
		this.#handles.set(handle, state);
		return state;
	}

	/** ask the peer for a keyframe of what it sends on a section (a PLI) */
	#askKeyframe(state: MediaState) {
		if (this.#closed || this.#ended || !this.#connected) return;
		this.#control({ op: 'keyframe', index: state.index, rid: '', kind: 'pli' });
	}

	/** an encoded frame for the stack to packetize and send, through the page's transform if it has one */
	#writeFrame = (frame: Frame, age: number) => {
		if (this.#closed) return;
		const state = this.#medias.get(frame.media);
		const port = state?.sendTransform;
		if (state && port)
			queueMicrotask(() => this.#transform(state, 'send', port, frame, age));
		// (an empty frame is for a transform: silence the encoder left out)
		else if (frame.payload.length) this.#packetize(frame, age);
	};
	#packetize(frame: Frame, age: number) {
		if (this.#closed) return;
		this.#stack.input(this.#id, IN_MEDIA_WRITE, encodeFrame(frame, age));
		this.#drain();
	}

	// --- encoded transforms ---

	/**
	 * The stream ids a section's frames carry: asked of the stack outside
	 * its records (a control call among them would take a result another
	 * waits for), and again at most twice a second while one is unknown
	 */
	#ssrcsOf(state: MediaState): { tx?: number; rx?: number } {
		const known = state.ssrcs;
		const now = performance.now();
		if (
			known &&
			((known.tx !== undefined && known.rx !== undefined) ||
				now - known.at < 500)
		)
			return known;
		const reports = this.#control({ op: 'rtcp', index: state.index });
		const id = (key: string) =>
			reports.error || !reports[key] ? undefined : Number(reports[key]);
		state.ssrcs = { tx: id('tx'), rx: id('rx'), at: now };
		return state.ssrcs;
	}

	/**
	 * A frame to the page's transform: what getMetadata() reads of it in
	 * the transform's worker, in Chrome's order (Chrome 157), and what it
	 * is to the stack again when it comes back
	 */
	#transform(
		state: MediaState,
		side: 'send' | 'receive',
		port: MessagePort,
		frame: Frame & { codec?: string },
		age: number,
	) {
		if (
			this.#closed ||
			port !== (side === 'send' ? state.sendTransform : state.receiveTransform)
		)
			return;
		const ids = this.#ssrcsOf(state);
		const ssrc = side === 'send' ? ids.tx : ids.rx;
		const now = performance.timeOrigin + performance.now();
		const meta: Record<string, unknown> = {};
		const audio = state.kind === 'audio';
		if (audio && side === 'send') meta.captureTime = now - age;
		meta.contributingSources = [];
		meta.mimeType =
			this.#codecOf(state.kind, frame.pt)?.mimeType ??
			`${state.kind}/${frame.codec ?? ''}`;
		meta.payloadType = frame.pt;
		if (side === 'receive') meta.receiveTime = now;
		meta.rtpTimestamp = Number(frame.time & 0xffffffffn);
		if (ssrc !== undefined) meta.synchronizationSource = ssrc;
		const key = (frame.flags & FLAG_KEYFRAME) !== 0;
		if (audio) {
			// (a silent frame's level is 0, as Chrome gives it)
			if (frame.level !== ABSENT)
				meta.audioLevel = audioLevelFromDb(frame.level);
			if (side === 'receive' && frame.seq !== undefined)
				meta.sequenceNumber = frame.seq;
		} else {
			// a sent picture's id, layers and dependencies as the encoder
			// made them, its size as encoded; a received one's as its
			// dependency descriptor says, and its size as the stack read it
			// (the descriptor's, else its keyframe's: rust/rtc/src/size.rs),
			// 0 by 0 for none
			const svc = frame.svc;
			if (svc) {
				meta.dependencies = svc.deps;
				meta.frameId = svc.id;
			}
			const sized = frame.width && frame.height;
			meta.height = sized ? frame.height : 0;
			meta.spatialIndex = svc?.spatial ?? 0;
			meta.temporalIndex = svc?.temporal ?? 0;
			meta.width = sized ? frame.width : 0;
		}
		const data = frame.payload.slice().buffer;
		// the frame as it was, but its bytes
		const rest: Partial<Frame> = { ...frame };
		delete rest.payload;
		const message: TransformFrame = {
			kind: state.kind,
			data,
			meta,
			back: { frame: rest, age, at: performance.now() },
		};
		if (!audio) message.type = key ? 'key' : 'delta';
		try {
			port.postMessage(message, [data]);
		} catch {
			// transform port closed or detached
		}
	}

	/** a frame back from the page's transform: sent, or decoded */
	#transformed(
		state: MediaState,
		side: 'send' | 'receive',
		port: MessagePort,
		message: TransformFrame,
	) {
		if (
			this.#closed ||
			port !== (side === 'send' ? state.sendTransform : state.receiveTransform)
		)
			return;
		const back = message?.back as
			{ frame: Omit<Frame, 'payload'>; age: number; at: number } | undefined;
		if (!back?.frame || !(message.data instanceof ArrayBuffer)) return;
		const frame = { ...back.frame, payload: new Uint8Array(message.data) };
		if (side === 'send') {
			// an empty frame is not sent, as Chrome sends none
			if (frame.payload.length)
				this.#packetize(frame, back.age + performance.now() - back.at);
		} else state.receiver?.frame(frame as Frame & { codec: string });
	}

	/**
	 * The page gave a sender or a receiver of the section a transform, or
	 * took it away, or made its encoded streams (`streams`): a transform
	 * has the frames while it is given (Chrome 157), the streams otherwise
	 */
	#setTransform(
		state: MediaState,
		side: 'send' | 'receive',
		port: MessagePort | null,
		streams = false,
	) {
		const ports = state.ports[side];
		const role = streams ? 'streams' : 'script';
		if (ports[role] !== port) ports[role]?.close();
		ports[role] = port;
		const now = ports.script ?? ports.streams;
		if (side === 'send') state.sendTransform = now;
		else state.receiveTransform = now;
		if (!port) return;
		port.onmessage = (event) =>
			this.#transformed(state, side, port, event.data as TransformFrame);
	}
	#dropTransforms(state: MediaState) {
		for (const side of ['send', 'receive'] as const)
			for (const streams of [false, true])
				this.#setTransform(state, side, null, streams);
	}

	/** what a section negotiated, as the stack has it now: its direction, and the payload to send */
	#negotiated(index: number) {
		const state = this.#medias.get(index);
		if (!state || this.#ended) return;
		const result = this.#control({ op: 'payloads', index });
		// a section no description has settled yet
		if (result.error) return;
		state.direction = (result.dir as Direction) ?? null;
		state.ssrcs = null;
		const payloads = parsePayloads(result.codecs ?? '');
		// the stack keeps its own parameters for a payload; what the peer
		// asked for (stereo, a bitrate, silence left out) is in its
		// description
		const described = midOf(this.#remote, state.mid);
		if (described) {
			const fmtps = all(described.attributes, 'fmtp');
			for (let p = 0; p < payloads.length; p++) {
				const payload = payloads[p];
				const prefix = `${payload.pt} `;
				for (let i = 0; i < fmtps.length; i++) {
					const value = fmtps[i];
					if (value.startsWith(prefix)) {
						payload.parameters = parseParameters(
							value.slice(value.indexOf(' ') + 1),
						);
						break;
					}
				}
			}
		}
		state.sender?.configure(payloads);
		// (the video receiver reads its payloads' formats; the audio
		// receiver's telephone events are timed on the audio's clock)
		if (state.receiver instanceof VideoReceiver)
			state.receiver.configure(payloads);
		// what the wire's payload types are, for the streams' counts: G.722
		// is stamped at 8000 Hz whatever the stack counts it at
		const payloadMap = new Map<number, { clock: number; sound: boolean }>();
		for (let i = 0; i < payloads.length; i++) {
			const payload = payloads[i];
			const rawName = payload.name;
			let isG722 = false;
			let isSound = true;
			const nlen = rawName.length;
			if (nlen === 4) {
				if (rawName === 'G722' || rawName === 'g722') {
					isG722 = true;
				} else if (
					rawName !== 'H264' &&
					rawName !== 'PCMU' &&
					rawName !== 'PCMA' &&
					rawName !== 'opus' &&
					(rawName.charCodeAt(0) | 32) === 103 &&
					rawName.charCodeAt(1) === 55 &&
					rawName.charCodeAt(2) === 50 &&
					rawName.charCodeAt(3) === 50
				) {
					isG722 = true;
				}
			} else if (nlen === 2) {
				if (
					rawName === 'CN' ||
					rawName === 'cn' ||
					((rawName.charCodeAt(0) | 32) === 99 &&
						(rawName.charCodeAt(1) | 32) === 110)
				) {
					isSound = false;
				}
			} else if (nlen === 3) {
				if (
					rawName === 'red' ||
					rawName === 'RED' ||
					((rawName.charCodeAt(0) | 32) === 114 &&
						(rawName.charCodeAt(1) | 32) === 101 &&
						(rawName.charCodeAt(2) | 32) === 100)
				) {
					isSound = false;
				}
			} else if (nlen === 15) {
				if (
					rawName === 'telephone-event' ||
					rawName.toLowerCase() === 'telephone-event'
				) {
					isSound = false;
				}
			}
			payloadMap.set(payload.pt, {
				clock: isG722 ? 8000 : payload.clock,
				sound: isSound,
			});
		}
		this.#stats.payloads(payloadMap);
		this.#activate(state);
	}

	/** a payload of the browser's (the template's line for it), as a codec stats entry tells it */
	#codecOf(kind: string, pt: number | null): CodecStats | null {
		if (pt === null) return null;
		const model = this.#template?.medias.find((media) => media.kind === kind);
		const map = model
			? all(model.attributes, 'rtpmap').find((value) =>
					value.startsWith(`${pt} `),
				)
			: undefined;
		if (!map) return null;
		const sp = map.indexOf(' ');
		const s1 = map.indexOf('/', sp + 1);
		const name = s1 === -1 ? map.slice(sp + 1) : map.slice(sp + 1, s1);
		const s2 = s1 === -1 ? -1 : map.indexOf('/', s1 + 1);
		const clock =
			s1 === -1
				? undefined
				: s2 === -1
					? map.slice(s1 + 1)
					: map.slice(s1 + 1, s2);
		const s3 = s2 === -1 ? -1 : map.indexOf('/', s2 + 1);
		const channels =
			s2 === -1
				? undefined
				: s3 === -1
					? map.slice(s2 + 1)
					: map.slice(s2 + 1, s3);
		const fmtp = all(model!.attributes, 'fmtp').find((value) =>
			value.startsWith(`${pt} `),
		);
		const out: {
			payloadType: number;
			mimeType: string;
			clockRate: number;
			channels?: number;
			sdpFmtpLine?: string;
		} = {
			payloadType: pt,
			mimeType: `${kind}/${name}`,
			clockRate: Number(clock),
		};
		if (kind === 'audio') out.channels = Number(channels || 1);
		if (fmtp !== undefined) out.sdpFmtpLine = fmtp.slice(fmtp.indexOf(' ') + 1);
		return out;
	}

	/**
	 * A section's streams for getStats(): what goes out once both
	 * descriptions are applied and the section sends, what came in once
	 * a packet has, what the peer's RTCP last said of each, and the sound
	 * as the worker measured it
	 */
	#mediaStats(state: MediaState, rtp: ReturnType<TransportStats['rtp']>) {
		const stats: MediaStats = {};
		if (state.mid === null || state.stopped) return stats;
		const isAudio = state.kind === 'audio';
		const audioSender = isAudio ? (state.sender as AudioSender | null) : null;
		const audioReceiver = isAudio
			? (state.receiver as AudioReceiver | null)
			: null;
		const videoReceiver = !isAudio
			? (state.receiver as VideoReceiver | null)
			: null;
		const source = audioSender?.source;
		if (source) stats.source = source;
		// the streams are the stack's once a negotiation has the section
		const reports = this.#control({ op: 'rtcp', index: state.index });
		if (reports.error) return stats;
		const number = (key: string) =>
			reports[key] === undefined || reports[key] === ''
				? undefined
				: Number(reports[key]);
		const when = (key: string) => Date.now() - number(key)! / 1000;
		const seconds = (key: string) =>
			number(key) === undefined ? undefined : number(key)! / 1e6;
		const tx = number('tx');
		const sending = audioSender?.sending ?? null;
		if (
			tx !== undefined &&
			state.direction !== null &&
			sends(state.direction)
		) {
			const count = rtp.sent.find((entry) => entry.ssrc === tx);
			stats.outbound = {
				ssrc: tx,
				codec: this.#codecOf(state.kind, count?.pt ?? sending?.pt ?? null),
				packets: count?.packets ?? 0,
				bytes: count?.bytes ?? 0,
				header: count?.header ?? 0,
				bitrate: sending?.bitrate ?? 0,
				active: !state.paused,
			};
			if (number('rr_age') !== undefined)
				stats.remoteInbound = {
					at: when('rr_age'),
					fractionLost: number('rr_fraction')! / 256,
					packetsLost: number('rr_lost')!,
					jitter: number('rr_jitter')!,
					roundTripTime: seconds('rr_rtt'),
					measurements: number('rr_rtts')!,
					totalRoundTripTime: seconds('rr_rtt_total')!,
				};
		}
		const rx = number('rx');
		const heard = rtp.received.find((entry) => entry.ssrc === rx);
		if (heard) {
			stats.inbound = {
				...heard,
				codec: this.#codecOf(state.kind, heard.pt),
				played: audioReceiver?.played ?? null,
				video: videoReceiver?.received ?? null,
			};
			if (number('sr_age') !== undefined)
				stats.remoteOutbound = {
					at: when('sr_age'),
					remoteTimestamp: number('sr_ntp')! / 1000,
					packets: number('sr_packets')!,
					bytes: number('sr_octets')!,
					reports: number('sr_count')!,
					roundTripTime: seconds('sr_rtt'),
					measurements: number('sr_rtts')!,
					totalRoundTripTime: seconds('sr_rtt_total')!,
				};
		}
		return stats;
	}

	/**
	 * The estimate shared by the video senders that send, after what the
	 * sound takes, and what they want told to the estimator (the least they
	 * send and the most, for its probing). Run after the stack's records
	 * are read: it makes control calls.
	 */
	#share() {
		if (this.#allocating) return;
		this.#allocating = true;
		queueMicrotask(() => {
			this.#allocating = false;
			if (this.#closed || this.#ended) return;
			const videos: VideoSender[] = [];
			let sounds = 0;
			for (const state of this.#medias.values()) {
				const sender = state.sender;
				if (sender instanceof VideoSender) {
					if (sender.sending) videos.push(sender);
				} else if (
					sender &&
					!state.paused &&
					!state.stopped &&
					state.direction !== null &&
					sends(state.direction)
				)
					sounds++;
			}
			const share =
				(this.#estimate - sounds * AUDIO_SHARE) / Math.max(1, videos.length);
			let desired = 0;
			for (let i = 0; i < videos.length; i++) {
				const sender = videos[i];
				sender.setTarget(share);
				desired += sender.desired;
			}
			const told = videos.length
				? `${videos.length * MIN_BITRATE}/${desired}`
				: '';
			if (told === this.#told) return;
			this.#told = told;
			if (videos.length)
				this.#control({
					op: 'bitrate',
					min: videos.length * MIN_BITRATE,
					desired: desired + sounds * AUDIO_SHARE,
				});
			else this.#control({ op: 'bitrate', min: 0, desired: 0 });
		});
	}

	/** a section sends when its direction says so and the connection is up */
	#activate(state: MediaState) {
		state.sender?.setActive(
			this.#connected &&
				!this.#closed &&
				!state.stopped &&
				!state.paused &&
				state.direction !== null &&
				sends(state.direction),
		);
		// what is heard after a section stopped receiving is a new start
		if (state.direction !== null && !receives(state.direction))
			state.receiver?.rearm();
		if (state.kind === 'video') this.#share();
	}

	/** the sections as they are, for the page's transceivers; `remote` is the peer's description */
	#sections(remote?: ParsedSdp): Negotiated {
		const medias: MediaSection[] = [];
		for (const state of this.#medias.values()) {
			const section: MediaSection = {
				handle: state.handle,
				kind: state.kind,
				mid: state.mid,
				direction: state.direction,
			};
			const described = midOf(remote, state.mid);
			if (described && state.rids.length) {
				// the layers the peer takes; a browser takes no simulcast, and
				// Chrome then sends the first layer alone (measured)
				const taken = layersOf(described);
				// (the first layer goes on when it takes none)
				const sent = taken.length ? taken : state.rids.slice(0, 1);
				const declined = new Set<string>();
				for (let i = 0; i < state.rids.length; i++) {
					const rid = state.rids[i]!;
					if (!sent.includes(rid)) declined.add(rid);
				}
				state.ridsDeclined = declined;
				if (state.sender instanceof VideoSender)
					state.sender.setAccepted(
						state.rids.filter((rid) => taken.includes(rid)),
					);
			}
			if (state.rids.length)
				section.layers =
					state.ridsDeclined.size === 0
						? state.rids.slice()
						: state.rids.filter((rid) => !state.ridsDeclined.has(rid));
			if (described) {
				section.remote = remoteOf(described);
				// a section the peer stopped: its port is 0
				if (described.port === '0') this.#stopped(state);
			}
			if (state.stopped) section.stopped = true;
			if (state.sender?.canTone) section.dtmf = true;
			if (state.sender instanceof VideoSender && state.sender.codecName)
				section.codec = state.sender.codecName;
			medias.push(section);
		}
		return { medias };
	}

	/** a stopped section sends and plays nothing more */
	#stopped(state: MediaState) {
		if (state.stopped) return;
		state.stopped = true;
		state.sender?.close();
		state.receiver?.close();
		this.#dropTransforms(state);
	}

	/**
	 * A section the peer offered first. The transceiver a browser makes for
	 * one receives only, until the page gives it something to send: that
	 * is what a later offer of this side says of it.
	 */
	#newFromPeer(index: number, kind: 'audio' | 'video'): MediaState {
		return this.#addMedia(index, kind, this.#nextHandle--, 'recvonly');
	}

	/**
	 * The stack's `index:mid` list: the names its sections have now. A
	 * section of ours that is not in it has no name (again: the offer that
	 * named it was rolled back). With the peer's offer, a section in the
	 * list that is new here is one the peer offered first. It goes to a
	 * transceiver the page made with addTrack and no offer has carried yet,
	 * when there is one of its kind and the peer receives on the section
	 * (as a browser pairs them: the stack's own section for that
	 * transceiver is taken back); otherwise the page gets a new
	 * transceiver for it.
	 */
	#takeMids(list: string | undefined, offer?: ParsedSdp) {
		if (!list) {
			for (const state of this.#medias.values()) state.mid = null;
			return;
		}
		const named = new Map<number, string>();
		const len = list.length;
		let start = 0;
		while (start <= len) {
			const comma = list.indexOf(',', start);
			const end = comma === -1 ? len : comma;
			const at = list.indexOf(':', start);
			if (at !== -1 && at < end) {
				let idx: number;
				if (at - start === 1) {
					const c0 = list.charCodeAt(start);
					idx = c0 >= 48 && c0 <= 57 ? c0 - 48 : Number(list.slice(start, at));
				} else if (at > start && at - start <= 15) {
					let acc = 0;
					let isInt = true;
					for (let ki = start; ki < at; ki++) {
						const kc = list.charCodeAt(ki);
						if (kc < 48 || kc > 57) {
							isInt = false;
							break;
						}
						acc = acc * 10 + (kc - 48);
					}
					idx = isInt ? acc : Number(list.slice(start, at));
				} else {
					idx = Number(list.slice(start, at));
				}
				named.set(idx, list.slice(at + 1, end));
			}
			if (comma === -1) break;
			start = comma + 1;
		}
		for (const state of this.#medias.values())
			if (!named.has(state.index)) state.mid = null;
		for (const [index, mid] of named) {
			let state = this.#medias.get(index);
			if (!state) {
				const section = midOf(offer, mid);
				const kind = section?.kind;
				if (!section || (kind !== 'audio' && kind !== 'video')) continue;
				if (receives(remoteOf(section).direction))
					for (const own of this.#handles.values())
						if (
							own.byTrack &&
							own.mid === null &&
							!own.stopped &&
							own.kind === kind
						) {
							state = own;
							break;
						}
				if (state) {
					this.#control({ op: 'withdraw', index: state.index });
					this.#medias.delete(state.index);
					state.index = index;
					if (state.sender) state.sender.media = index;
					this.#medias.set(index, state);
				} else state = this.#newFromPeer(index, kind);
			}
			state.mid = mid;
			this.#negotiated(index);
		}
	}

	/**
	 * How the sections of a local description are written (sdp.ts): what
	 * each transceiver wants, or in an answer what it takes of the offer,
	 * and what its sender is called. Chrome names a sender once its
	 * transceiver wants to send or a description has had it send, with
	 * the source it sends from, whichever way the section goes now.
	 */
	#describe(local: ParsedSdp, answers: ParsedSdp | null) {
		const styles = new Map<string, SectionStyle>();
		for (const state of this.#medias.values()) {
			const section = midOf(local, state.mid);
			if (!section || state.mid === null) continue;
			const stopped = state.stopped || section.port === '0';
			let direction = state.wanted;
			state.rejected =
				!!answers &&
				!stopped &&
				rejects(
					section,
					this.#template?.medias.find((media) => media.kind === state.kind),
					state.codecs,
				);
			if (answers) {
				const offered = midOf(answers, state.mid);
				const theirs = offered ? remoteOf(offered).direction : 'inactive';
				direction = directionOf(
					sends(state.wanted) && receives(theirs),
					receives(state.wanted) && sends(theirs),
				);
				state.answer = stopped ? null : direction;
			}
			const named = !stopped && (sends(state.wanted) || state.everSent);
			const ssrcs: string[] = [];
			const groups = named ? all(section.attributes, 'ssrc-group') : [];
			if (named) {
				for (const value of all(section.attributes, 'ssrc')) {
					const sp = value.indexOf(' ');
					const ssrc = sp === -1 ? value : value.slice(0, sp);
					if (!ssrcs.includes(ssrc)) ssrcs.push(ssrc);
				}
				// a section that has not sent: the source it will send from
				if (!ssrcs.length && state.direction !== null && !state.rids.length) {
					const made = this.#control({ op: 'ssrc', index: state.index });
					if (made.ssrc) ssrcs.push(made.ssrc);
					if (made.ssrc && made.rtx) {
						ssrcs.push(made.rtx);
						groups.push(`FID ${made.ssrc} ${made.rtx}`);
					}
				}
			}
			let paused: Set<string>;
			if (state.ridsOff.size === 0 && state.ridsDeclined.size === 0) {
				paused = EMPTY_PAUSED;
			} else if (state.ridsDeclined.size === 0) {
				paused = new Set(state.ridsOff);
			} else if (state.ridsOff.size === 0) {
				paused = new Set(state.ridsDeclined);
			} else {
				paused = new Set(state.ridsOff);
				for (const rid of state.ridsDeclined) paused.add(rid);
			}
			styles.set(state.mid, {
				direction: stopped ? 'inactive' : direction,
				sender: named
					? { streams: [...state.streams], track: state.track }
					: null,
				ssrcs,
				groups,
				exts: state.exts,
				codecs: state.codecs,
				rejected: state.rejected,
				legacy: state.legacyCodecs,
				rids: state.rids,
				paused,
				layered: state.layered,
			});
		}
		this.#styles = styles;
		this.#answers = answers;
		this.#offered = !answers;
	}

	/** an answer was applied: what the section has agreed on from here */
	#settle(state: MediaState, answer: Media | undefined) {
		if (!answer) return;
		if (state.direction !== null && sends(state.direction))
			state.everSent = true;
		state.exts = extensionsOf(answer);
	}

	#schedule(ms: number) {
		if (this.#timer !== null) clearTimeout(this.#timer);
		if (this.#ended) return;
		this.#timer = setTimeout(
			() => {
				this.#timer = null;
				if (this.#ended) return;
				this.#stack.tick(this.#id);
				this.#drain();
			},
			Math.min(ms, 60000),
		);
	}

	#transmit(payload: Uint8Array) {
		const transmit = decodeTransmit(payload);
		// without consent only checks go out (what is not STUN is the
		// connection's own traffic), and once it expired only the answers
		// to the peer's checks (a STUN response's first byte is 1)
		const first = transmit.payload[0];
		if (this.#consent && (first > 3 || (this.#consent > 1 && first !== 1)))
			return;
		this.#stats.sent(transmit.source, transmit.destination, transmit.payload);
		if (this.#stats.unanswered !== null) this.#watchConsent();
		// from a relayed address: through that allocation's TURN server
		const relay = this.#relays.get(transmit.source);
		if (relay) {
			relay.send(transmit.destination, transmit.payload);
			return;
		}
		const key = `${transmit.proto}/${transmit.destination}`;
		// what is not a STUN message is the connection's own traffic: it
		// goes on the nominated pair's stream, which stays while it does
		// even when the agent has dropped that pair (an ICE restart drops
		// them all, and DTLS goes on where it was until the next is chosen)
		if (transmit.payload[0] > 3 && this.#sendPath !== key) {
			const before = this.#sendPath;
			this.#sendPath = key;
			if (before !== null && !this.#live.has(before)) this.#drop(before);
		}
		let stream = this.#streams.get(key);
		if (!stream) {
			if (
				this.#refused.has(key) &&
				(transmit.proto === 'tcp' || transmit.payload[0] > 3)
			)
				return;
			this.#refused.delete(key);
			stream = this.#open(transmit.proto, transmit.destination);
			this.#streams.set(key, stream);
		}
		stream.send(transmit.payload);
	}

	/**
	 * The agent gave up on every pair with this remote: its stream is
	 * closed, as the browser stops checking it (the wisp server closes
	 * the socket it opened for it). Should the agent pair with it again,
	 * the next transmit opens another.
	 */
	#drop(key: string) {
		const stream = this.#streams.get(key);
		if (!stream) return;
		this.#streams.delete(key);
		stream.close();
	}

	/** what the agent pairs with now: the streams to the others go */
	#remotes(list: string) {
		this.#live.clear();
		if (list) {
			let pos = 0;
			const len = list.length;
			while (pos <= len) {
				const comma = list.indexOf(',', pos);
				if (comma === -1) {
					this.#live.add(pos === 0 ? list : list.slice(pos));
					break;
				}
				this.#live.add(list.slice(pos, comma));
				pos = comma + 1;
			}
		}
		for (const key of this.#streams.keys())
			if (!this.#live.has(key) && key !== this.#sendPath) this.#drop(key);
		for (const key of this.#refused)
			if (!this.#live.has(key)) this.#refused.delete(key);
	}

	/** a stream to `remote` (`host:port`), a wisp one or the bridge to another document */
	#open(proto: 'udp' | 'tcp', remote: string): Stream {
		const { host, port } = splitAddress(remote);
		const name = this.#bridgeNames.get(host);
		if (name) {
			const bridge = this.#openBridge();
			return {
				send: (bytes) => {
					const copy = bytes.slice();
					try {
						bridge.postMessage({
							to: name,
							from: this.#name,
							fromPort: this.#localPort,
							data: copy.buffer,
						} satisfies BridgeMessage);
					} catch {
						// bridge channel closed during teardown
					}
				},
				close: () => {},
			};
		}
		// a stream the server refused or closed: the stack's checks to this
		// remote time out as to an unreachable one (#refused says when it
		// is asked again)
		const lost = () => {
			this.#streams.delete(`${proto}/${remote}`);
			this.#refused.add(`${proto}/${remote}`);
		};
		if (proto === 'udp')
			return new WispStream(
				this.#opener.stream(proto, host, port),
				(bytes) => this.#receive(proto, remote, bytes),
				lost,
			);
		// ICE-TCP (RFC 6544): a TCP stream to a passive candidate, each
		// packet after its length in two bytes (RFC 4571)
		let partial: Uint8Array | null = null;
		let partialLen = 0;
		const stream = new WispStream(
			this.#opener.stream('tcp', host, port),
			(bytes) => {
				let buffered = bytes;
				let bufferedLen = bytes.length;
				let fromPartial = false;
				if (partialLen > 0 && partial) {
					const needed = partialLen + bytes.length;
					if (needed > partial.length) {
						let nextCap = Math.max(partial.length * 2, 256);
						while (nextCap < needed) nextCap *= 2;
						const grown = new Uint8Array(nextCap);
						grown.set(partial.subarray(0, partialLen));
						partial = grown;
					}
					partial.set(bytes, partialLen);
					partialLen = needed;
					buffered = partial;
					bufferedLen = needed;
					fromPartial = true;
				}
				let at = 0;
				while (bufferedLen - at >= 2) {
					const length = (buffered[at] << 8) | buffered[at + 1];
					if (bufferedLen - at - 2 < length) break;
					this.#receive(
						'tcp',
						remote,
						buffered.subarray(at + 2, at + 2 + length),
						this.#tcpLocal,
					);
					at += 2 + length;
				}
				const rem = bufferedLen - at;
				if (fromPartial && partial) {
					if (rem > 0) {
						if (at > 0) partial.copyWithin(0, at, bufferedLen);
						partialLen = rem;
					} else {
						partialLen = 0;
						if (partial.length > 65536) partial = null;
					}
				} else if (rem > 0) {
					if (!partial || rem > partial.length) {
						let nextCap = Math.max((partial?.length ?? 0) * 2, 256);
						while (nextCap < rem) nextCap *= 2;
						partial = new Uint8Array(nextCap);
					}
					partial.set(bytes.subarray(at, bufferedLen));
					partialLen = rem;
				} else {
					partialLen = 0;
					if (partial && partial.length > 65536) partial = null;
				}
			},
			lost,
		);
		return {
			send: (bytes) => {
				const framed = new Uint8Array(2 + bytes.length);
				framed[0] = bytes.length >> 8;
				framed[1] = bytes.length & 0xff;
				framed.set(bytes, 2);
				stream.send(framed);
			},
			close: () => stream.close(),
		};
	}

	/** a datagram from `remote`, received at `local` (the stack's own address, or a relayed one) */
	#receive(
		proto: 'udp' | 'tcp',
		remote: string,
		bytes: Uint8Array,
		local = this.#local,
	) {
		this.#stats.received(local, remote, bytes);
		if (this.#ended) return;
		// a check of the peer's after consent expired: Chrome makes a pair
		// of it again, which reads disconnected until its own check is
		// answered
		if (this.#consent > 1 && bytes[0] === 0 && bytes[1] === 1)
			this.#consentRestart();
		this.#stack.input(
			this.#id,
			IN_DATAGRAM,
			encodeDatagram(proto, remote, local, bytes),
		);
		this.#drain();
		this.#consentBack();
	}

	/** a check on the selected pair was answered: consent is fresh again */
	#consentBack() {
		if (
			!this.#consent ||
			this.#peerGone !== null ||
			this.#stats.unanswered !== null
		)
			return;
		this.#consent = 0;
		this.#setIce('connected');
		this.#setConnection('connected');
	}

	/** the next step of consent, when the selected pair's checks go unanswered */
	#watchConsent() {
		const since = this.#peerGone ?? this.#stats.unanswered;
		if (since === null || !this.#connected || this.#consent > 1) return;
		const due = since + (this.#consent ? CONSENT_EXPIRED_MS : CONSENT_LOST_MS);
		if (due === this.#consentDue) return;
		this.#consentDue = due;
		clearTimeout(this.#consentTimer);
		this.#consentTimer = setTimeout(() => {
			this.#consentDue = 0;
			if (this.#ended || (this.#peerGone ?? this.#stats.unanswered) !== since)
				return;
			if (this.#consent) {
				this.#consent = 2;
				this.#setConnection('failed');
				return;
			}
			this.#consent = 1;
			this.#setIce('disconnected');
			this.#setConnection('disconnected');
			this.#watchConsent();
		}, due - performance.now());
	}

	/**
	 * An ICE restart, or a check of the peer's after consent expired
	 * (Chrome makes a pair of it again): the connection checks again, and
	 * reads disconnected until a check of its own is answered
	 */
	#consentRestart() {
		if (this.#consent < 2) return;
		this.#consent = 1;
		this.#stats.unanswered = performance.now();
		this.#setConnection('disconnected');
		this.#watchConsent();
	}

	#openBridge(): BroadcastChannel {
		if (this.#bridge) return this.#bridge;
		const bridge = new BroadcastChannel(storeName(WEBRTC_CHANNEL));
		bridge.onmessage = ({ data }: MessageEvent<BridgeMessage>) => {
			if (!data || data.to !== this.#name) return;
			const address = this.#bridgeAddress(data.from);
			this.#receive(
				'udp',
				joinAddress(address, data.fromPort),
				new Uint8Array(data.data),
			);
		};
		this.#bridge = bridge;
		return bridge;
	}

	/** the address standing for another document's name here */
	#bridgeAddress(name: string): string {
		let address = this.#bridgeAddresses.get(name);
		if (!address) {
			address = `${BRIDGE_NET}${1 + this.#bridgeAddresses.size}`;
			this.#bridgeAddresses.set(name, address);
			this.#bridgeNames.set(address, name);
			this.#openBridge();
		}
		return address;
	}

	#stackEvent(fields: Record<string, string>) {
		switch (fields.ev) {
			case 'ice':
				// the stack's agent starts at once; a browser's connection is
				// "new" until it has a remote description to check against
				if (this.#remoteSet)
					this.#stackIce(fields.state as RTCIceConnectionState);
				else this.#heldIce = fields.state as RTCIceConnectionState;
				break;
			case 'connected': {
				this.#connected = true;
				// the DTLS transport's: the peer's certificate, as the page reads it
				const der = this.#remoteDer();
				this.#event(
					{ ev: 'dtls', state: 'connected', certificate: der?.buffer ?? null },
					der ? [der.buffer] : [],
				);
				this.#setConnection('connected');
				for (const state of this.#medias.values()) this.#activate(state);
				break;
			}
			// a section the stack has now: one of the page's that an answer
			// confirmed, or one the peer offered
			case 'media': {
				const index = Number(fields.index);
				const state =
					this.#medias.get(index) ??
					this.#addMedia(
						index,
						fields.kind === 'video' ? 'video' : 'audio',
						this.#nextHandle--,
						'recvonly',
					);
				state.mid = fields.mid ?? '';
				this.#stale.add(index);
				break;
			}
			case 'media_changed':
				this.#stale.add(Number(fields.index));
				break;
			// what the connection can send now: the video senders share it
			case 'bitrate':
				this.#estimate = Number(fields.bps) || this.#estimate;
				this.#share();
				break;
			// the peer lost a picture (a PLI or a FIR): the next is a keyframe
			case 'keyframe': {
				const sender = this.#medias.get(Number(fields.index))?.sender;
				if (sender instanceof VideoSender) sender.keyframe(fields.rid ?? '');
				break;
			}
			case 'channel_open': {
				const channel = Number(fields.index);
				const id = fields.stream === undefined ? null : Number(fields.stream);
				const known = this.#channels.get(channel);
				if (known) {
					known.open = true;
					this.#event({ ev: 'channelOpen', channel, id });
				} else {
					const options: ChannelOptions = {
						label: fields.label ?? '',
						ordered: fields.ordered !== '0',
						maxPacketLifeTime:
							fields.maxPacketLifeTime === undefined
								? null
								: Number(fields.maxPacketLifeTime),
						maxRetransmits:
							fields.maxRetransmits === undefined
								? null
								: Number(fields.maxRetransmits),
						protocol: fields.protocol ?? '',
						negotiated: fields.negotiated !== undefined,
						id,
					};
					this.#channels.set(channel, { options, open: true });
					this.#event({ ev: 'datachannel', channel, options, id });
				}
				break;
			}
			case 'channel_close':
				this.#event({ ev: 'channelClose', channel: Number(fields.index) });
				this.#channels.delete(Number(fields.index));
				break;
			// the stack counts a channel's own open handshake as buffered
			// bytes; a page sees only what it sent
			case 'remotes':
				this.#remotes(fields.list ?? '');
				break;
			case 'pairs':
				this.#stats.pairs(fields.list ?? '');
				break;
			case 'buffered':
				if (this.#channels.get(Number(fields.index))?.sent)
					this.#event({
						ev: 'buffered',
						channel: Number(fields.index),
						amount: Number(fields.amount),
					});
				break;
			case 'buffered_low':
				if (this.#channels.get(Number(fields.index))?.sent)
					this.#event({ ev: 'channelLow', channel: Number(fields.index) });
				break;
			// the peer closed its end (a DTLS close_notify, an SCTP abort):
			// every channel closes at once, and the connection's consent runs
			// out from now, as the browser's checks go unanswered (Chrome:
			// disconnected about 5 s later, failed 10 s after that)
			case 'closed': {
				const abort =
					fields.abort === undefined
						? undefined
						: peerAbort(Number(fields.abort), fields.reason ?? '');
				this.#event({ ev: 'dtls', state: 'closed', certificate: null });
				for (const channel of this.#channels.keys())
					this.#event({ ev: 'channelClose', channel, abort });
				this.#channels.clear();
				for (const state of this.#medias.values())
					state.sender?.setActive(false);
				if (!this.#connected) {
					this.#setIce('failed');
					this.#setConnection('failed');
				} else {
					this.#stats.unanswered ??= performance.now();
					this.#peerGone ??= this.#stats.unanswered;
					this.#watchConsent();
				}
				break;
			}
			case 'error':
				this.#event({ ev: 'error', message: fields.message ?? '' });
				break;
		}
	}

	/** the agent's state as the page's two state machines show it */
	#stackIce(state: RTCIceConnectionState) {
		// the agent gave up on every pair without ever having connected:
		// Chrome's connection reads failed, its iceConnectionState (and its
		// ICE transport) disconnected (157, measured: both 15.05 s after
		// the first check, at the turn that gives up the last pair)
		if (state === 'disconnected' && !this.#connected) {
			this.#setIce('disconnected');
			this.#setConnection('failed');
			return;
		}
		// once consent is lost, it alone says when the connection is back
		if (this.#consent) return;
		// Chrome's agent never says "completed" (its ICE transport has no
		// such state, measured on 152 and 156, end-of-candidates both ways
		// or not): connected is as far as it goes
		if (state === 'completed') state = 'connected';
		// Chrome's agent is checking once it has a pair to check: a remote
		// candidate added, or a check of the peer's heard
		if (state === 'checking') {
			// an ICE restart, of this side's or the peer's: Chrome's
			// connection reads connected throughout while the old pair
			// carries on (156 always, 152 most often, measured with werift
			// and with Chrome as the peer)
			if (this.#iceState === 'connected') return;
			if (this.#stats.paired) this.#checking();
			else this.#checkingHeld = true;
			return;
		}
		this.#checkingHeld = false;
		if (state === 'connected') {
			if (this.#iceState === 'new') this.#checking();
			// a pair is selected before the agent says it is connected
			this.#stats.settle();
		}
		this.#setIce(state);
		// Chrome stops gathering once a pair of the current credentials is
		// up: what a server has not answered by then is never shown
		if (state === 'connected') this.#stopGathering();
		if (state === 'disconnected') this.#setConnection('disconnected');
		else if (state === 'connected' && this.#connected)
			this.#setConnection('connected');
	}
	#checking() {
		this.#setIce('checking');
		if (this.#connectionState === 'new') this.#setConnection('connecting');
	}
	#setIce(state: RTCIceConnectionState) {
		if (this.#iceState === state || this.#closed) return;
		this.#iceState = state;
		this.#event({ ev: 'ice', state });
	}
	#setConnection(state: RTCPeerConnectionState) {
		if (this.#connectionState === state || this.#closed) return;
		this.#connectionState = state;
		this.#event({ ev: 'connection', state });
	}
	#setGathering(state: RTCIceGatheringState) {
		if (this.#gathering === state) return;
		this.#gathering = state;
		this.#event({ ev: 'gathering', state });
	}

	// --- the local description and its candidates ---

	/**
	 * A candidate as Chrome writes one. What the page signals is not what
	 * the stack pairs with (the peer learns this side from its checks, as a
	 * peer-reflexive candidate), so the foundation and the priority are
	 * Chrome's for the type: a decimal foundation, and the priorities of a
	 * host, a server-reflexive and a UDP relay candidate on one network.
	 */
	#candidate(
		type: 'host' | 'srflx' | 'relay',
		address: string,
		port: number | string,
		related: [string, number | string] | null,
		server = '',
		priority = type === 'relay' ? '' : CANDIDATE_PRIORITY[type],
	): string {
		// FNV-1a of what Chrome's foundation covers: the type, the base and
		// the server
		let hash = 0x811c9dc5;
		for (const char of `${type}/${this.#name}/${server}`)
			hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0;
		let line = `candidate:${hash} 1 udp ${priority} ${address} ${port} typ ${type}`;
		if (related) line += ` raddr ${related[0]} rport ${related[1]}`;
		const trailer = this.#trailer();
		for (let i = 0; i < trailer.length; i++) line += ' ' + trailer[i];
		return line;
	}

	/**
	 * The ICE credentials the stack's description carries: new ones after
	 * an ICE restart, which also starts gathering over
	 */
	#takeCredentials() {
		const media = this.#lastLocal?.medias[0];
		if (!media) return;
		const own = (name: string) =>
			first(media.attributes, name) ?? first(this.#lastLocal!.session, name);
		const ufrag = own('ice-ufrag');
		const pwd = own('ice-pwd');
		if (ufrag && ufrag !== this.#ufrag) {
			if (this.#ufrag) this.#consentRestart();
			this.#ufrag = ufrag;
			// each restart's candidates are of the next generation, as Chrome numbers them
			this.#generation++;
			this.#resetGathering();
		}
		if (pwd) this.#pwd = pwd;
	}

	#render(parsed: ParsedSdp): string {
		return renderChrome(parsed, {
			sessionId: this.#sessionId,
			version: this.#version,
			candidates: this.#shown,
			ufrag: this.#ufrag,
			pwd: this.#pwd,
			fingerprint: this.#fingerprint,
			template: this.#template,
			offer: this.#offered,
			answers: this.#answers,
			cname: this.#cname,
			sections: this.#styles,
		});
	}

	#pushLocal() {
		if (this.#lastLocal)
			this.#event({ ev: 'local', sdp: this.#render(this.#lastLocal) });
	}

	/** `base`: the address the stack sends from for it; `url`: the server it came from */
	#show(
		candidate: string,
		base: string | null,
		url = '',
		relayProtocol?: string,
	) {
		this.#shown.push(candidate);
		this.#stats.local(candidate, base, url, relayProtocol);
		const mid = this.#lastLocal?.medias[0]
			? (first(this.#lastLocal.medias[0].attributes, 'mid') ?? '0')
			: '0';
		const init: CandidateInit = {
			candidate,
			sdpMid: mid,
			sdpMLineIndex: 0,
			usernameFragment: this.#ufrag,
			url,
			relayProtocol: relayProtocol ?? null,
		};
		this.#pushLocal();
		this.#event({ ev: 'icecandidate', candidate: init });
	}

	/** the trailing fields Chrome writes on a candidate it shows */
	#trailer(): string[] {
		return [
			'generation',
			String(this.#generation),
			'ufrag',
			this.#ufrag,
			'network-cost',
			'999',
		];
	}

	/** gathering, as Chrome runs it after setLocalDescription: the host candidate, then each server */
	#gather() {
		if (this.#gathering !== 'new' || this.#closed) return;
		this.#setGathering('gathering');
		const relayOnly = this.#config.iceTransportPolicy === 'relay';
		// the host candidate: this document's name, which resolves nowhere
		// but in the bridge between two documents of this browser
		if (!relayOnly) {
			this.#show(
				this.#candidate('host', this.#name, this.#localPort, null),
				this.#local,
			);
			// the TCP candidate that connects out, which Chrome gathers and
			// never signals behind mDNS names: only the stats report lists it
			this.#stats.local(
				this.#candidate('host', this.#name, 9, null, 'tcp')
					.replace(' udp 2113937151 ', ' tcp 1509957375 ')
					.replace(' typ host ', ' typ host tcptype active '),
				this.#tcpLocal,
			);
			// another document given the name checks it before this one has
			// any of its candidates: it is heard, a peer reflexive candidate
			this.#openBridge();
		}
		// Chrome's gathering runs in steps 50 ms apart, the last one for TCP
		// candidates (which it shows none of behind mDNS names): it is
		// complete no sooner than that, measured 118 to 144 ms after it began
		const timer = setTimeout(() => {
			phases.done = true;
			this.#gathered();
		}, GATHER_STEPS_MS);
		const phases: Gatherer = {
			done: false,
			stop: () => {
				phases.done = true;
				clearTimeout(timer);
			},
			quiet: () => phases.stop(),
		};
		this.#gatherers.push(phases);
		// one Binding request per server address, as Chrome asks it once; a
		// TURN server is asked as a STUN server too
		const asked = new Set<string>();
		const servers = parseServers(this.#config);
		for (const server of servers) {
			const address = joinAddress(server.host, server.port);
			if (!relayOnly && server.transport === 'udp' && !asked.has(address)) {
				asked.add(address);
				this.#query(server);
			}
			// as Chrome, which allocates on no system port but 53, 80 and 443
			if (
				server.relay &&
				(server.port >= 1024 ||
					server.port === 53 ||
					server.port === 80 ||
					server.port === 443)
			)
				this.#allocate(server, relayPriority(server, servers));
		}
		this.#gathered();
	}

	/** gathering is complete once every gatherer is */
	#gathered() {
		if (this.#gathering !== 'gathering') return;
		if (!this.#gatherers.every((gatherer) => gatherer.done)) return;
		for (const late of this.#lateErrors.splice(0)) late();
		// Chrome tells the state before the end of candidates
		this.#setGathering('complete');
		this.#event({ ev: 'icecandidate', candidate: null });
	}

	/**
	 * An icecandidateerror as Chrome words one: `url` is the server as it
	 * asked it (stun:host:port for a Binding request, whatever the page's
	 * URL said, turn:host:port?transport= for an allocation), and a
	 * connection that never came up (`local` false) has no local address
	 */
	#candidateError(
		url: string,
		errorCode: number,
		errorText: string,
		local = true,
	) {
		this.#event({
			ev: 'icecandidateerror',
			error: {
				address: local ? '0.0.0.x' : null,
				port: local ? this.#localPort : null,
				url,
				errorCode,
				errorText,
				hostCandidate: local ? `0.0.0.x:${this.#localPort}` : ':0',
			},
		});
	}

	/** a Binding request to a server, for a srflx candidate */
	#query(server: Server) {
		const { bytes, id } = bindingRequest();
		const timers: ReturnType<typeof setTimeout>[] = [];
		let stream: Stream | null = null;
		let over = false;
		let muted = false;
		const end = () => {
			over = true;
			for (const timer of timers) clearTimeout(timer);
			stream?.close();
		};
		const gatherer: Gatherer = {
			done: false,
			stop: () => {
				gatherer.done = true;
				end();
			},
			quiet: () => {
				gatherer.done = true;
				muted = true;
			},
		};
		this.#gatherers.push(gatherer);
		const finish = (error?: boolean) => {
			if (over) return;
			gatherer.done = true;
			end();
			if (muted) return;
			if (error)
				this.#candidateError(
					`stun:${joinAddress(server.host, server.port)}`,
					701,
					'STUN binding request timed out.',
				);
			this.#gathered();
		};
		stream = new WispStream(
			this.#opener.stream('udp', server.host, server.port),
			(answer) => {
				if (over || !isAnswerTo(answer, id)) return;
				if (muted) {
					finish();
					return;
				}
				const reflexive = reflexiveOf(answer);
				if (!reflexive || 'error' in reflexive) {
					finish(true);
					return;
				}
				// the related address is the host's, which Chrome hides
				this.#show(
					this.#candidate(
						'srflx',
						reflexive.address,
						reflexive.port,
						['0.0.0.0', 0],
						joinAddress(server.host, server.port),
					),
					null,
					serverUrl(server),
				);
				finish();
			},
			() => {
				// refused by the wisp server (no UDP, a private address): as a
				// server that never answers
			},
		);
		for (const ms of STUN_SCHEDULE_MS)
			timers.push(setTimeout(() => stream?.send(bytes), ms));
		timers.push(setTimeout(() => finish(true), STUN_GIVE_UP_MS));
	}

	/**
	 * An allocation on a TURN server, for a relay candidate: over UDP, or
	 * over a TCP stream (TLS by the transport's own stack for `turns:`).
	 * What Chrome tells of a server it cannot use, measured on 152 and
	 * 156: a connection that fails (refused, a certificate it does not
	 * take, no TLS within 30 s) is a 701 "Failed to establish connection"
	 * with no local address; one that never answers is the allocate
	 * timeout, as over UDP; refused credentials are a 401.
	 */
	#allocate(server: Server, priority: string) {
		let muted = false;
		const gatherer: Gatherer = {
			done: false,
			stop: () => {},
			quiet: () => {
				gatherer.done = true;
				muted = true;
			},
		};
		this.#gatherers.push(gatherer);
		const url = `${server.tls ? 'turns' : 'turn'}:${joinAddress(server.host, server.port)}?transport=${server.transport}`;
		// over TCP the error has no local address: the socket is the
		// connection's, and Chrome tells none of it
		const overUdp = server.transport === 'udp';
		let relayed: string | null = null;
		let allocation: TurnAllocation | null = null;
		let connecting: ReturnType<typeof setTimeout> | null = null;
		const report = (code: number, text: string) => {
			const tell = () => this.#candidateError(url, code, text, overUdp);
			if (
				server.transport === 'tcp' &&
				(!server.tls || this.#config.tlsErrorsAtEnd)
			)
				this.#lateErrors.push(tell);
			else tell();
		};
		const unconnected = () => {
			if (connecting !== null) clearTimeout(connecting);
			connecting = null;
			if (gatherer.done) return;
			gatherer.done = true;
			allocation?.close();
			if (!muted) report(701, 'Failed to establish connection');
			this.#gathered();
		};
		const stream = new WispStream(
			this.#opener.stream(
				server.transport,
				server.host,
				server.port,
				server.tls,
			),
			(bytes) => allocation?.receive(bytes),
			() => {
				// a UDP stream the server refused is a server that never answers
				if (overUdp) return;
				// a connection that went away takes its allocation along
				if (relayed) {
					this.#relays.delete(relayed);
					allocation?.close();
				} else unconnected();
			},
			() => {
				if (connecting !== null) clearTimeout(connecting);
				connecting = null;
			},
		);
		if (!overUdp) connecting = setTimeout(unconnected, CONNECT_MS);
		allocation = new TurnAllocation({
			username: server.username,
			credential: server.credential,
			stream,
			framed: !overUdp,
			onAllocated: (address, mapped) => {
				// gathering ended meanwhile: the relay is not shown, nor kept
				if (muted) {
					allocation?.close();
					return;
				}
				relayed = joinAddress(address.address, address.port);
				const result = this.#control({
					op: 'relay_candidate',
					addr: relayed,
					local: this.#local,
				});
				if (result.candidate) {
					this.#relays.set(relayed, allocation!);
					// the related address is this side's as the server saw it:
					// the edge's, as in the srflx candidate
					this.#show(
						this.#candidate(
							'relay',
							address.address,
							address.port,
							[mapped?.address ?? '0.0.0.0', mapped?.port ?? 0],
							serverUrl(server),
							priority,
						),
						relayed,
						serverUrl(server),
						server.tls ? 'tls' : server.transport,
					);
				}
				gatherer.done = true;
				this.#gathered();
			},
			onFailed: (reason) => {
				if (relayed) this.#relays.delete(relayed);
				if (gatherer.done) return;
				gatherer.done = true;
				if (connecting !== null) clearTimeout(connecting);
				if (reason === 'timeout')
					report(701, 'TURN allocate request timed out.');
				else report(401, 'Unauthorized.');
				this.#gathered();
			},
			onData: (peer, bytes) => {
				if (relayed) this.#receive('udp', peer, bytes, relayed);
			},
		});
		gatherer.stop = () => {
			gatherer.done = true;
			if (connecting !== null) clearTimeout(connecting);
			if (relayed) this.#relays.delete(relayed);
			allocation?.close();
		};
	}

	/** the end of gathering once connected: the gatherers still waiting give up, unheard */
	#stopGathering() {
		if (this.#gathering !== 'gathering') return;
		for (const gatherer of this.#gatherers)
			if (!gatherer.done) gatherer.quiet();
		this.#gathered();
	}

	#resetGathering() {
		for (const gatherer of this.#gatherers) gatherer.stop();
		this.#gatherers = [];
		this.#lateErrors = [];
		this.#shown = [];
		this.#gathering = 'new';
	}

	// --- the page's requests ---

	#request(request: Request) {
		const reply = (value: unknown) =>
			this.#post({ seq: request.seq, ok: true, value });
		const fail = (name: string, message: string) =>
			this.#post({ seq: request.seq, ok: false, name, message });
		try {
			switch (request.op) {
				case 'createOffer': {
					const restarting = request.iceRestart || this.#restart;
					if (restarting) {
						const restarted = this.#control({ op: 'ice_restart' });
						if (restarted.error) throw restarted.error;
						this.#restart = false;
					}
					// what the sections this offer adds are called: one name
					// for each section no offer has carried, and one for a
					// data section
					let unnamed = 1;
					for (const state of this.#medias.values())
						if (state.mid === null) unnamed++;
					const nextNames = this.#mids.next(unnamed);
					let names = nextNames.length ? nextNames[0] : '';
					for (let i = 1; i < nextNames.length; i++)
						names += `,${nextNames[i]}`;
					const result = this.#control({
						op: 'offer',
						names,
					});
					if (result.error) throw result.error;
					if (restarting) this.#keepRemotes();
					this.#stats.offered(true);
					this.#mids.saw(result.sdp ?? '');
					this.#lastLocal = parseSdp(result.sdp ?? '');
					this.#takeMids(result.mids);
					// an offer leaves the DTLS role to the answer, a later one too
					for (const media of this.#lastLocal.medias)
						for (const attribute of media.attributes)
							if (attribute[0] === 'setup') attribute[1] = 'actpass';
					this.#describe(this.#lastLocal, null);
					this.#takeCredentials();
					this.#version++;
					reply(this.#render(this.#lastLocal));
					break;
				}
				case 'createAnswer': {
					if (!this.#pendingAnswer) throw 'no remote offer to answer';
					this.#lastLocal = this.#pendingAnswer;
					this.#describe(this.#lastLocal, this.#remote);
					this.#takeCredentials();
					this.#version++;
					reply(this.#render(this.#lastLocal));
					break;
				}
				case 'setLocal': {
					if (request.type === 'rollback') {
						this.#takeMids(this.#control({ op: 'rollback' }).mids);
						reply(this.#sections());
						break;
					}
					// a sender's track is measured from its first local description
					for (const state of this.#medias.values())
						if (
							midOf(this.#lastLocal, state.mid) &&
							state.sender instanceof AudioSender
						)
							state.sender.measure();
					// The answer takes effect: the stack answered when it read
					// the offer, with all the offer gave; what the page's
					// transceivers took of it is the sections' direction now.
					if (request.type === 'answer')
						for (const state of this.#medias.values()) {
							// rejected: the peer stops it, and so does this side
							if (state.rejected) {
								state.rejected = false;
								state.answer = null;
								this.#control({ op: 'stop', index: state.index });
								this.#stopped(state);
								continue;
							}
							if (state.answer === null) continue;
							if (state.direction !== state.answer)
								this.#control({
									op: 'direction_now',
									index: state.index,
									dir: state.answer,
								});
							state.answer = null;
							this.#negotiated(state.index);
							this.#settle(state, midOf(this.#lastLocal, state.mid));
						}
					reply(this.#sections());
					// a description of no section has no transport to gather for
					if (!this.#lastLocal?.medias.length) break;
					this.#localSet = true;
					for (const candidate of this.#heldRemotes.splice(0))
						try {
							this.#addRemote(candidate);
						} catch (error) {
							// one the stack refuses: dropped, as it would drop it
						}
					this.#gather();
					break;
				}
				case 'setRemote': {
					if (request.type === 'rollback') {
						this.#takeMids(this.#control({ op: 'rollback' }).mids);
						reply(this.#sections());
						break;
					}
					const shaped =
						request.type === 'offer' ? offerForStack(request.sdp) : null;
					if (!shaped && !/^m=/m.test(request.sdp)) {
						// no section: nothing for the stack, and the answer is as bare
						if (request.type === 'offer')
							this.#pendingAnswer = {
								origin: null,
								session: [],
								medias: [],
								bare: true,
							};
						reply(this.#sections());
						break;
					}
					const { sdp, candidates } = stripCandidates(
						withGroup(shaped?.sdp ?? request.sdp),
					);
					// with the names the stack was shown for sections of none
					const described = parseSdp(shaped?.sdp ?? request.sdp);
					const before = this.#remote;
					this.#remote = described;
					let result: Record<string, string>;
					if (request.type === 'offer') {
						// All of what each section offers is taken here: what the
						// page's transceivers want of it is known when the page
						// answers, and applied when it sets that answer. The
						// stack tells of a new section only once its media
						// flows; with a direction named for it, it numbers the
						// section now.
						const fields: Record<string, string> = { op: 'remote_offer', sdp };
						for (let at = 0; at < described.medias.length; at++) {
							const media = described.medias[at];
							if (media.kind === 'audio' || media.kind === 'video')
								fields[`dir${at}`] = 'sendrecv';
						}
						result = this.#control(fields);
					} else result = this.#control({ op: 'answer', sdp });
					if (result.error) {
						this.#remote = before;
						throw result.error;
					}
					this.#mids.saw(shaped?.sdp ?? request.sdp);
					if (shaped) {
						this.#pendingAnswer = parseSdp(result.sdp ?? '');
						// the answer mirrors what the stack was not shown
						this.#pendingAnswer.ungrouped = !shaped.grouped;
						for (
							let index = 0;
							index < this.#pendingAnswer.medias.length;
							index++
						) {
							const media = this.#pendingAnswer.medias[index];
							media.protocol = shaped.protocols[index] ?? media.protocol;
						}
						this.#takeMids(result.mids, described);
						// what the next offer of this side states: the
						// transceiver's own direction, not what was taken here
						for (const state of this.#medias.values())
							if (midOf(described, state.mid))
								this.#control({
									op: 'direction',
									index: state.index,
									dir: state.wanted,
								});
					}
					// what the peer asks of a section it already had may have
					// changed with this description
					for (const state of this.#medias.values()) {
						this.#negotiated(state.index);
						if (request.type === 'answer')
							this.#settle(state, midOf(described, state.mid));
					}
					// the description's candidates, as if each had been added
					for (const candidate of candidates)
						if (this.#localSet)
							try {
								this.#addRemote(candidate);
							} catch (error) {
								// one the stack refuses: dropped, as it would drop it
							}
						else this.#heldRemotes.push(candidate);
					const ufrag = /^a=ice-ufrag:(.*)$/m.exec(request.sdp)?.[1].trim();
					if (ufrag && this.#remoteUfrag && ufrag !== this.#remoteUfrag) {
						this.#keepRemotes();
						this.#consentRestart();
					}
					this.#remoteUfrag = ufrag ?? this.#remoteUfrag;
					this.#stats.offered(request.type !== 'offer');
					this.#remoteSet = true;
					reply(this.#sections(described));
					if (this.#heldIce) {
						const held = this.#heldIce;
						this.#heldIce = null;
						this.#stackIce(held);
					}
					break;
				}
				case 'addCandidate': {
					if (!candidateFields(request.candidate))
						throw 'Expect line: candidate:<candidate-str>';
					if (this.#localSet) this.#addRemote(request.candidate);
					else this.#heldRemotes.push(request.candidate);
					reply(null);
					break;
				}
				case 'createChannel': {
					const { options } = request;
					const fields: Record<string, string | number> = {
						op: 'channel',
						label: options.label,
						ordered: options.ordered ? 1 : 0,
						protocol: options.protocol,
					};
					if (options.maxRetransmits !== null)
						fields.maxRetransmits = options.maxRetransmits;
					else if (options.maxPacketLifeTime !== null)
						fields.maxPacketLifeTime = options.maxPacketLifeTime;
					if (options.negotiated && options.id !== null)
						fields.negotiated = options.id;
					const result = this.#control(fields);
					if (result.error) throw result.error;
					const channel = Number(result.index);
					this.#channels.set(channel, { options, open: false });
					reply(channel);
					break;
				}
				case 'send': {
					const sending = this.#channels.get(request.channel);
					if (sending) sending.sent = true;
					const bytes =
						typeof request.data === 'string'
							? text.encode(request.data)
							: new Uint8Array(request.data);
					const status = this.#stack.input(
						this.#id,
						IN_CHANNEL_SEND,
						encodeChannelSend(request.channel, request.binary, bytes),
					);
					const result = this.#drain(true);
					if (status !== 0) throw result?.error ?? 'send failed';
					reply(null);
					break;
				}
				case 'closeChannel': {
					this.#event({ ev: 'channelClosing', channel: request.channel });
					this.#control({ op: 'channel_close', index: request.channel });
					reply(null);
					break;
				}
				case 'lowThreshold': {
					this.#control({
						op: 'low_threshold',
						index: request.channel,
						value: request.value,
					});
					reply(null);
					break;
				}
				case 'addMedia': {
					const mediaCmd: Record<string, string | number> = {
						op: 'media',
						kind: request.kind,
						dir: request.direction,
						// what the section's `a=msid` names: the track's first
						// stream, or none ("-")
						stream: request.streams[0] ?? '-',
						// the stack names the section's source after its track
						// (the RTCP CNAME): the connection's one name
						track: this.#cname,
					};
					// simulcast: the layers the offer names
					if (request.rids?.length) {
						let rids = request.rids[0];
						for (let i = 1; i < request.rids.length; i++)
							rids += `,${request.rids[i]}`;
						mediaCmd.rids = rids;
					}
					const result = this.#control(mediaCmd);
					if (result.error) throw result.error;
					const added = this.#addMedia(
						Number(result.index),
						request.kind,
						request.handle,
						request.direction,
						request.streams,
						request.track,
						request.byTrack,
					);
					added.rids = request.rids ?? [];
					added.layered = !!request.layered || added.rids.length > 1;
					reply(null);
					break;
				}
				case 'mediaStreams': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					state.streams = request.streams;
					reply(null);
					break;
				}
				case 'mediaDirection': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					const result = this.#control({
						op: 'direction',
						index: state.index,
						dir: request.direction,
					});
					if (result.error) throw result.error;
					state.wanted = request.direction;
					reply(null);
					break;
				}
				case 'stopMedia': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					// one no offer has carried is taken back: nothing to stop
					this.#control({
						op: state.mid === null ? 'withdraw' : 'stop',
						index: state.index,
					});
					this.#stopped(state);
					reply(null);
					break;
				}
				case 'codecPreferences': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					state.codecs = request.codecs;
					state.legacyCodecs = request.legacy;
					reply(null);
					break;
				}
				case 'mediaEncoding': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					state.paused = !request.active;
					if (state.sender instanceof VideoSender && request.encodings) {
						state.sender.setEncodings(request.encodings);
						const ridsOff = new Set<string>();
						for (let i = 0; i < request.encodings.length; i++) {
							const encoding = request.encodings[i];
							if (encoding.rid && !encoding.active) {
								ridsOff.add(encoding.rid);
							}
						}
						state.ridsOff = ridsOff;
					}
					this.#activate(state);
					reply(null);
					break;
				}
				case 'sendTrack': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					const { sender } = state;
					if (sender instanceof VideoSender) {
						sender.setTrack(
							request.readable as ReadableStream<VideoFrame> | null,
						);
						this.#share();
					} else
						sender?.setTrack(
							request.readable as ReadableStream<AudioData> | null,
						);
					reply(null);
					break;
				}
				case 'receiveTrack': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					const { receiver } = state;
					if (receiver instanceof VideoReceiver)
						receiver.setTrack(
							request.writable as WritableStream<VideoFrame> | null,
						);
					else
						receiver?.setTrack(
							request.writable as WritableStream<AudioData> | null,
						);
					reply(null);
					break;
				}
				case 'transform': {
					const state = this.#handles.get(request.handle);
					if (!state) {
						request.port?.close();
						throw 'no such media section';
					}
					this.#setTransform(
						state,
						request.side,
						request.port,
						request.streams === true,
					);
					reply(null);
					break;
				}
				case 'dtmf': {
					const state = this.#handles.get(request.handle);
					if (!state) throw 'no such media section';
					state.sender?.tone(request.tone, request.duration);
					reply(null);
					break;
				}
				case 'setConfiguration':
					this.#config = request.config;
					reply(null);
					break;
				case 'restartIce':
					this.#restart = true;
					reply(null);
					break;
				case 'stats': {
					const rtp = this.#stats.rtp();
					const transport = this.#stats.report();
					const media: StatsReply['media'] = new Array(this.#medias.size);
					let mediaIdx = 0;
					for (const state of this.#medias.values()) {
						media[mediaIdx++] = {
							handle: state.handle,
							mid: state.mid,
							direction: state.direction,
							sent: state.sender?.stats ?? null,
							received: state.receiver?.stats ?? null,
							...this.#mediaStats(state, rtp),
						};
					}
					reply({
						// the transport's: failed once it has no pair left
						ice:
							transport.pairs.length || !this.#stats.paired
								? this.#iceState
								: 'failed',
						connection: this.#connectionState,
						local: this.#shown,
						media,
						transport,
						ufrag: this.#ufrag,
						certificate: base64(this.#certificate.certificate),
						fingerprint: this.#fingerprint,
						remoteCertificate: this.#remoteCertificate(),
					} satisfies StatsReply);
					break;
				}
				case 'close':
					reply(null);
					this.close();
					break;
			}
		} catch (error) {
			fail('OperationError', String((error as Error)?.message ?? error));
		}
	}

	/** a remote candidate the page added: at an address, or at a name */
	#addRemote(candidate: string) {
		const fields = candidateFields(candidate);
		if (!fields) return;
		if (!isAddress(fields.address)) {
			this.#addNamed(candidate);
			return;
		}
		// a TCP candidate that only connects out (`tcptype active`) is one
		// no side connects to: the stack is not given it, and Chrome checks
		// it no more
		const tcptype = fields.rest[fields.rest.indexOf('tcptype') + 1];
		const proto = fields.protocol;
		const isTcp =
			proto.length === 3 &&
			(proto.charCodeAt(0) | 32) === 116 &&
			(proto.charCodeAt(1) | 32) === 99 &&
			(proto.charCodeAt(2) | 32) === 112;
		const reachable =
			!isTcp ||
			(fields.rest.includes('tcptype') &&
				(tcptype === 'passive' || tcptype === 'so'));
		const line = candidateLine(fields);
		// known before the stack checks it: its first check goes at once
		this.#stats.remote(
			candidate,
			joinAddress(fields.address, Number(fields.port)),
			this.#remoteUfrag,
		);
		const result = reachable
			? this.#control({ op: 'remote_candidate', candidate: line })
			: {};
		if (reachable && !result.error)
			this.#remoteLines.set(
				`${fields.protocol}/${joinAddress(fields.address, Number(fields.port))}`,
				line,
			);
		if (result.error) throw result.error;
	}

	/**
	 * After an ICE restart, of either side: the stack's agent drops every
	 * remote candidate, and a description read before the new candidates
	 * were gathered has none (a page that sets it at once). Chrome goes on
	 * finding the peer where it was (the peer's checks with the new
	 * credentials make their address a candidate again); the stack is given
	 * the old ones back, without a ufrag of their own, so that it checks
	 * them with the new credentials. A candidate given again is ignored.
	 */
	#keepRemotes() {
		for (const line of this.#remoteLines.values()) {
			let candidate = line;
			const idx = line.indexOf(' ufrag ');
			if (idx !== -1) {
				const len = line.length;
				let end = idx + 7;
				let fallback = false;
				while (end < len) {
					const c = line.charCodeAt(end);
					if (c >= 128) {
						fallback = true;
						break;
					}
					if (
						c === 32 ||
						c === 9 ||
						c === 10 ||
						c === 13 ||
						c === 12 ||
						c === 11
					) {
						break;
					}
					end++;
				}
				candidate =
					fallback || end === idx + 7
						? line.replace(UFRAG_RE, '')
						: line.slice(0, idx) + line.slice(end);
			}
			this.#control({
				op: 'remote_candidate',
				candidate,
			});
		}
	}

	/** a remote candidate at a name: another document's, reached over the bridge */
	#addNamed(candidate: string) {
		const fields = candidateFields(candidate);
		if (!fields) return;
		if (!fields.address.endsWith('.local')) return;
		const address = this.#bridgeAddress(fields.address);
		this.#stats.remote(
			candidate,
			joinAddress(address, Number(fields.port)),
			this.#remoteUfrag,
		);
		fields.address = address;
		const line = candidateLine(fields);
		this.#control({ op: 'remote_candidate', candidate: line });
		this.#remoteLines.set(
			`${fields.protocol}/${joinAddress(address, Number(fields.port))}`,
			line,
		);
	}

	/** the peer's certificate and its fingerprint, once the handshake showed it */
	#remoteCertificate(): { base64: string; fingerprint: string } | null {
		const { fingerprint } = this.#control({ op: 'remote_cert' });
		const bytes = this.#remoteDer();
		return bytes && { base64: base64(bytes), fingerprint };
	}
	#remoteDer(): Uint8Array<ArrayBuffer> | null {
		const { der } = this.#control({ op: 'remote_cert' });
		if (!der) return null;
		const bytes = new Uint8Array(der.length >> 1);
		for (let at = 0; at < bytes.length; at++) {
			const pos = at * 2;
			bytes[at] =
				(hexNibble(der.charCodeAt(pos)) << 4) |
				hexNibble(der.charCodeAt(pos + 1));
		}
		return bytes;
	}

	/**
	 * Closed for the page at once. The stack says goodbye first (the SCTP
	 * shutdown, the DTLS close_notify), so that the peer's channels close
	 * now and not when its checks time out: it is driven a moment longer,
	 * on the streams it has, and then everything goes.
	 */
	close() {
		if (this.#closed) return;
		this.#closed = true;
		this.#port.close();
		for (const state of this.#medias.values()) {
			state.sender?.close();
			state.receiver?.close();
			this.#dropTransforms(state);
		}
		this.#control({ op: 'close' });
		setTimeout(() => this.#end(), CLOSE_LINGER_MS);
	}

	#end() {
		if (this.#ended) return;
		this.#ended = true;
		this.#resetGathering();
		if (this.#timer !== null) clearTimeout(this.#timer);
		clearTimeout(this.#consentTimer);
		for (const stream of this.#streams.values()) stream.close();
		this.#streams.clear();
		this.#bridge?.close();
		this.#stack.destroy(this.#id);
	}
}
