// What `getStats()` says of the transport (docs/webrtc-over-wisp.md, section
// 15): the candidates, the pairs and their counters, the selected pair, the
// DTLS parameters. The worker carries every datagram of a connection, so it
// counts them itself, by the pair of addresses each one travels between:
// a STUN request or response for the checks, anything else for the bytes
// (Chrome's counters leave the checks out). The selected pair is the one
// ICE nominated: a check with USE-CANDIDATE that was answered, whichever
// side sent it, or else the pair the stack sends DTLS on. The DTLS
// version, cipher suite and SRTP profile are read off the ServerHello as
// it passes, whichever side sent it.

import { candidateFields, type CandidateFields } from './sdp';

/** a candidate as a stats entry tells it */
export interface CandidateReport {
	id: string;
	type: string;
	/** empty where Chrome shows none: a name, or a peer reflexive address */
	address: string;
	port: number;
	priority: number;
	foundation: string;
	protocol: string;
	usernameFragment: string;
	/** local, from a server: its URL as the page wrote it */
	url?: string;
	relayProtocol?: string;
	/** the candidate as the page's RTCIceCandidate for it reads */
	line: string;
}

export interface PairReport {
	local: string;
	remote: string;
	state: 'waiting' | 'in-progress' | 'succeeded';
	nominated: boolean;
	writable: boolean;
	priority: number;
	bytesSent: number;
	bytesReceived: number;
	packetsSent: number;
	packetsReceived: number;
	requestsSent: number;
	requestsReceived: number;
	responsesSent: number;
	responsesReceived: number;
	consentRequestsSent: number;
	totalRoundTripTime: number;
	currentRoundTripTime?: number;
	lastPacketSentTimestamp?: number;
	lastPacketReceivedTimestamp?: number;
}

export interface TransportReport {
	locals: CandidateReport[];
	remotes: CandidateReport[];
	pairs: PairReport[];
	/** index in `pairs` */
	selected: number | null;
	selectedChanges: number;
	iceRole: 'unknown' | 'controlling' | 'controlled';
	dtlsRole: 'unknown' | 'client' | 'server';
	tlsVersion?: string;
	dtlsCipher?: string;
	srtpCipher?: string;
}

/**
 * An RTP stream as the wire shows it: SRTP leaves the header in the clear,
 * so the worker counts each stream's packets, header and payload bytes,
 * and for one it receives the losses and the jitter, as RFC 3550 counts
 * them (A.3, A.8)
 */
export interface RtpCount {
	ssrc: number;
	/** the payload type of its last sound (not an event or comfort noise) */
	pt: number | null;
	packets: number;
	/** what the packets carried: less the header and SRTP's tag */
	bytes: number;
	header: number;
	/** when the last packet went or came (ms since 1970) */
	last: number;
	/** received: packets expected and not received */
	lost?: number;
	/** received: the interarrival jitter, in seconds */
	jitter?: number;
}

interface Received extends RtpCount {
	/** the extended highest sequence number, and the first */
	highest: number;
	base: number;
	/** the last packet's arrival less its RTP time, in seconds */
	transit: number | null;
}

/** what a payload type is: its clock, and whether it is sound */
export interface PayloadKind {
	clock: number;
	sound: boolean;
}

/** SRTP's authentication tag, by the profile DTLS negotiated */
const TAGS: Record<number, number> = { 1: 10, 2: 4, 7: 16, 8: 16 };

interface Candidate extends CandidateReport {
	remote: boolean;
}

function copyCandidateReport(c: Candidate): CandidateReport {
	const out: CandidateReport = {
		id: c.id,
		type: c.type,
		address: c.address,
		port: c.port,
		priority: c.priority,
		foundation: c.foundation,
		protocol: c.protocol,
		usernameFragment: c.usernameFragment,
		line: c.line,
	};
	if (c.url !== undefined) out.url = c.url;
	if (c.relayProtocol !== undefined) out.relayProtocol = c.relayProtocol;
	return out;
}

/** the selected pair as RTCIceTransport.getSelectedCandidatePair() tells it */
export interface SelectedPair {
	local: string;
	remote: string;
}

interface Pair extends Omit<PairReport, 'local' | 'remote' | 'priority'> {
	local: Candidate;
	remote: Candidate;
	/** the agent has it (`pairs`): getStats lists it */
	listed: boolean;
}

const ID_CHARS =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** an id as Chrome names a candidate's entry: `I` and eight characters */
function candidateId(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	let id = 'I';
	for (const byte of bytes) id += ID_CHARS[byte & 63];
	return id;
}

const CIPHERS: Record<number, string> = {
	0x1301: 'TLS_AES_128_GCM_SHA256',
	0x1302: 'TLS_AES_256_GCM_SHA384',
	0x1303: 'TLS_CHACHA20_POLY1305_SHA256',
	0xc02b: 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256',
	0xc02c: 'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384',
	0xc02f: 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256',
	0xc030: 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384',
	0xcca8: 'TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256',
	0xcca9: 'TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256',
};
const SRTP_PROFILES: Record<number, string> = {
	1: 'SRTP_AES128_CM_HMAC_SHA1_80',
	2: 'SRTP_AES128_CM_HMAC_SHA1_32',
	7: 'SRTP_AEAD_AES_128_GCM',
	8: 'SRTP_AEAD_AES_256_GCM',
};

const STUN_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;

interface Stun {
	type: number;
	transaction: string;
	priority: number | null;
	/** the sender's ufrag: the second half of USERNAME */
	ufrag: string | null;
	role: 'controlling' | 'controlled' | null;
	/** a check that nominates its pair */
	nominates: boolean;
}

const HEX_BYTES: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_BYTES[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const UTF8_DECODER = new TextDecoder();

const readU16 = (bytes: Uint8Array, at: number): number =>
	(bytes[at] << 8) | bytes[at + 1];

const readU32 = (bytes: Uint8Array, at: number): number =>
	((bytes[at] << 24) |
		(bytes[at + 1] << 16) |
		(bytes[at + 2] << 8) |
		bytes[at + 3]) >>>
	0;

function readStun(bytes: Uint8Array): Stun | null {
	if (bytes.length < 20 || bytes[0] > 1) return null;
	if (readU32(bytes, 4) !== STUN_COOKIE) return null;
	const transaction =
		HEX_BYTES[bytes[8]!] +
		HEX_BYTES[bytes[9]!] +
		HEX_BYTES[bytes[10]!] +
		HEX_BYTES[bytes[11]!] +
		HEX_BYTES[bytes[12]!] +
		HEX_BYTES[bytes[13]!] +
		HEX_BYTES[bytes[14]!] +
		HEX_BYTES[bytes[15]!] +
		HEX_BYTES[bytes[16]!] +
		HEX_BYTES[bytes[17]!] +
		HEX_BYTES[bytes[18]!] +
		HEX_BYTES[bytes[19]!];
	const stun: Stun = {
		type: readU16(bytes, 0),
		transaction,
		priority: null,
		ufrag: null,
		role: null,
		nominates: false,
	};
	for (let at = 20; at + 4 <= bytes.length;) {
		const type = readU16(bytes, at);
		const length = readU16(bytes, at + 2);
		const value = at + 4;
		if (value + length > bytes.length) break;
		if (type === 0x0024 && length === 4) stun.priority = readU32(bytes, value);
		else if (type === 0x802a) stun.role = 'controlling';
		else if (type === 0x8029) stun.role = 'controlled';
		else if (type === 0x0025) stun.nominates = true;
		else if (type === 0x0006) {
			const name = UTF8_DECODER.decode(bytes.subarray(value, value + length));
			const colon = name.indexOf(':');
			if (colon >= 0) stun.ufrag = name.slice(colon + 1);
		}
		at = value + ((length + 3) & ~3);
	}
	return stun;
}

/** the ServerHello of a DTLS handshake record, if `bytes` starts with one */
function readServerHello(
	bytes: Uint8Array,
): { version: number; cipher: number; srtp: number | null } | null {
	// record: type 22, version, epoch 0, sequence, length; then the handshake
	// header (type 2, length, sequence, fragment offset and length)
	if (bytes.length < 25 + 38 || bytes[0] !== 22 || bytes[3] || bytes[4])
		return null;
	if (bytes[13] !== 2) return null;
	// a fragment that is not the message's start says nothing here
	if (readU16(bytes, 19) || bytes[21]) return null;
	let at = 25;
	let version = readU16(bytes, at);
	at += 2 + 32;
	at += 1 + bytes[at];
	if (at + 3 > bytes.length) return null;
	const cipher = readU16(bytes, at);
	at += 3;
	let srtp: number | null = null;
	if (at + 2 <= bytes.length) {
		const end = Math.min(bytes.length, at + 2 + readU16(bytes, at));
		at += 2;
		while (at + 4 <= end) {
			const type = readU16(bytes, at);
			const length = readU16(bytes, at + 2);
			if (type === 43 && length === 2) version = readU16(bytes, at + 4);
			if (type === 14 && length >= 4) srtp = readU16(bytes, at + 6);
			at += 4 + length;
		}
	}
	return { version, cipher, srtp };
}

/**
 * A remote candidate as Chrome writes it back: its own words in its own
 * order, the generation always, the user name (the description's when the
 * line has none), the network's id and cost where they are not zero
 */
const lowerProtocol = (protocol: string): string =>
	protocol === 'udp' || protocol === 'tcp'
		? protocol
		: protocol === 'UDP'
			? 'udp'
			: protocol === 'TCP'
				? 'tcp'
				: protocol.toLowerCase();

function remoteLine(fields: CandidateFields, ufrag: string): string {
	const value = (key: string) => {
		const at = fields.rest.indexOf(key);
		return at >= 0 && at + 1 < fields.rest.length ? fields.rest[at + 1] : null;
	};
	const parts = [
		`candidate:${fields.foundation}`,
		fields.component,
		lowerProtocol(fields.protocol),
		fields.priority,
		fields.address,
		fields.port,
		'typ',
		fields.type,
	];
	const related = value('raddr');
	if (related !== null)
		parts.push('raddr', related, 'rport', value('rport') ?? '0');
	const tcp = value('tcptype');
	if (tcp !== null) parts.push('tcptype', tcp);
	parts.push('generation', value('generation') ?? '0');
	const own = value('ufrag') ?? ufrag;
	if (own) parts.push('ufrag', own);
	for (const key of ['network-id', 'network-cost']) {
		const given = value(key);
		if (given !== null && Number(given) > 0) parts.push(key, given);
	}
	let out = parts[0];
	for (let i = 1; i < parts.length; i++) out += ' ' + parts[i];
	return out;
}

export class TransportStats {
	/** by the address the stack sends from: its own, or a relayed one */
	#bases = new Map<string, Candidate>();
	#locals: Candidate[] = [];
	/** by the address the stack sends to */
	#remoteAt = new Map<string, Candidate>();
	#remotes: Candidate[] = [];
	#pairs = new Map<string, Pair>();
	#selected: Pair | null = null;
	#selectedChanges = 0;
	/**
	 * When the first check on the selected pair that is not answered yet
	 * was sent (performance.now()), null when the last was answered: what
	 * Chrome's consent freshness counts from (RFC 7675)
	 */
	unanswered: number | null = null;
	#asked = new Map<string, { pair: Pair; at: number; nominates: boolean }>();
	/** checks of the peer's that nominate their pair, until answered */
	#nominating = new Map<string, Pair>();
	#onSelect: (pair: SelectedPair) => void;
	#onPair: () => void;
	#iceRole: TransportReport['iceRole'] = 'unknown';
	#dtlsRole: TransportReport['dtlsRole'] = 'unknown';
	#hello: ReturnType<typeof readServerHello> = null;
	#sentRtp = new Map<number, RtpCount>();
	#receivedRtp = new Map<number, Received>();
	#payloads = new Map<number, PayloadKind>();

	/** `onSelect`: ICE selected another pair; `onPair`: the first pair formed */
	constructor(
		onSelect: (pair: SelectedPair) => void = () => {},
		onPair: () => void = () => {},
	) {
		this.#onSelect = onSelect;
		this.#onPair = onPair;
	}

	/** a pair has formed: a check went to one of the peer's candidates, or came from the peer */
	get paired() {
		return this.#pairs.size > 0;
	}

	/** the side that offers first controls, until a check says otherwise */
	offered(local: boolean) {
		if (this.#iceRole === 'unknown')
			this.#iceRole = local ? 'controlling' : 'controlled';
	}

	/**
	 * A candidate the page was shown. `base` is the address the stack sends
	 * from for it (a reflexive candidate has its host's, and no pair of its
	 * own); `url` the server it came from.
	 */
	local(line: string, base: string | null, url = '', relayProtocol?: string) {
		const fields = candidateFields(line);
		if (!fields) return;
		const ufragAt = fields.rest.indexOf('ufrag');
		const ufrag = ufragAt >= 0 ? (fields.rest[ufragAt + 1] ?? '') : '';
		const candidate: Candidate = {
			id: candidateId(),
			remote: false,
			type: fields.type,
			address: isMdnsLocal(fields.address) ? '' : fields.address,
			port: Number(fields.port),
			priority: Number(fields.priority),
			foundation: fields.foundation,
			protocol: lowerProtocol(fields.protocol),
			usernameFragment: ufrag,
			line: line.startsWith('candidate:') ? line : `candidate:${line}`,
		};
		if (url) candidate.url = url;
		if (relayProtocol) candidate.relayProtocol = relayProtocol;
		this.#locals.push(candidate);
		if (base !== null) this.#bases.set(base, candidate);
	}

	/**
	 * A candidate the page added: `at` is the address the stack was given
	 * for it. One at an address a check already showed takes the place of
	 * the peer reflexive candidate made for it, as in Chrome's report
	 */
	remote(line: string, at: string, ufrag: string) {
		const fields = candidateFields(line);
		if (!fields) return;
		const known = this.#remoteAt.get(at);
		if (known && known.type !== 'prflx') return;
		const own = fields.rest[fields.rest.indexOf('ufrag') + 1];
		const candidate: Candidate = known ?? ({ remote: true } as Candidate);
		candidate.id = candidateId();
		candidate.type = fields.type;
		candidate.address = isMdnsLocal(fields.address) ? '' : fields.address;
		candidate.port = Number(fields.port);
		candidate.priority = Number(fields.priority);
		candidate.foundation = fields.foundation;
		candidate.protocol = lowerProtocol(fields.protocol);
		candidate.usernameFragment =
			fields.rest.includes('ufrag') && own !== undefined ? own : ufrag;
		candidate.line = remoteLine(fields, ufrag);
		if (known) return;
		this.#remotes.push(candidate);
		this.#remoteAt.set(at, candidate);
	}

	#pair(local: string, remote: string, stun: Stun | null): Pair | null {
		const key = `${local}|${remote}`;
		let pair = this.#pairs.get(key);
		if (pair) return pair;
		const from = this.#bases.get(local);
		if (!from) return null;
		let to = this.#remoteAt.get(remote);
		if (!to) {
			// an address no candidate named: the peer's, as a check showed it
			if (!stun || stun.type !== BINDING_REQUEST) return null;
			const port = Number(remote.slice(remote.lastIndexOf(':') + 1));
			const priority = stun.priority ?? 0;
			const foundation = String(crypto.getRandomValues(new Uint32Array(1))[0]);
			const ufrag = stun.ufrag ?? '';
			to = {
				id: candidateId(),
				remote: true,
				type: 'prflx',
				address: '',
				port,
				priority,
				foundation,
				protocol: 'udp',
				usernameFragment: ufrag,
				// Chrome hides the address it saw the peer at
				line: `candidate:${foundation} 1 udp ${priority} redacted-ip.invalid ${port} typ prflx generation 0 ufrag ${ufrag} network-cost 999`,
			};
			this.#remotes.push(to);
			this.#remoteAt.set(remote, to);
		}
		pair = {
			local: from,
			remote: to,
			state: 'waiting',
			nominated: false,
			writable: false,
			bytesSent: 0,
			bytesReceived: 0,
			packetsSent: 0,
			packetsReceived: 0,
			requestsSent: 0,
			requestsReceived: 0,
			responsesSent: 0,
			responsesReceived: 0,
			consentRequestsSent: 0,
			totalRoundTripTime: 0,
			listed: true,
		};
		this.#pairs.set(key, pair);
		if (this.#pairs.size === 1) this.#onPair();
		return pair;
	}

	/**
	 * The agent's pairs (`base|remote|writable`, comma separated): getStats
	 * lists these, from when the agent forms one (waiting, before its first
	 * check) until it gives up on it, and with them their remotes, as
	 * Chrome's does
	 */
	pairs(list: string) {
		for (const pair of this.#pairs.values()) pair.listed = false;
		if (!list) return;
		let start = 0;
		const len = list.length;
		while (start < len) {
			const comma = list.indexOf(',', start);
			const end = comma === -1 ? len : comma;
			const entry =
				start === 0 && end === len ? list : list.slice(start, end);
			start = comma === -1 ? len : comma + 1;
			const p1 = entry.indexOf('|');
			const base = p1 === -1 ? entry : entry.slice(0, p1);
			const p2 = p1 === -1 ? -1 : entry.indexOf('|', p1 + 1);
			const remote =
				p1 === -1
					? undefined
					: p2 === -1
						? entry.slice(p1 + 1)
						: entry.slice(p1 + 1, p2);
			const p3 = p2 === -1 ? -1 : entry.indexOf('|', p2 + 1);
			const writable =
				p2 === -1
					? undefined
					: p3 === -1
						? entry.slice(p2 + 1)
						: entry.slice(p2 + 1, p3);
			if (remote === undefined) continue;
			const pair = this.#pair(base, remote, null);
			if (!pair) continue;
			pair.listed = true;
			pair.writable = writable === '1';
		}
	}

	/** a datagram the stack sent from `local` to `remote` */
	sent(local: string, remote: string, bytes: Uint8Array) {
		const stun = readStun(bytes);
		const pair = this.#pair(local, remote, null);
		if (!pair) return;
		if (stun) {
			if (stun.type === BINDING_REQUEST) {
				pair.requestsSent++;
				if (pair === this.#selected) this.unanswered ??= performance.now();
				// Chrome's pair is in progress while a check is out, and
				// counts those after the first answer as consent's
				if (pair.responsesReceived) pair.consentRequestsSent++;
				pair.state = 'in-progress';
				if (stun.role) this.#iceRole = stun.role;
				this.#asked.set(stun.transaction, {
					pair,
					at: performance.now(),
					nominates: stun.nominates,
				});
				// a check that is never answered is not kept for ever
				if (this.#asked.size > 256)
					this.#asked.delete(this.#asked.keys().next().value!);
			} else if (stun.type === BINDING_SUCCESS) {
				pair.responsesSent++;
				// the peer nominated this pair, and it is answered
				if (this.#nominating.delete(stun.transaction)) this.#select(pair);
			}
			return;
		}
		pair.packetsSent++;
		pair.bytesSent += bytes.length;
		pair.lastPacketSentTimestamp = Date.now();
		// what is not a check travels on the pair the stack chose
		this.#select(pair);
		this.#dtls(bytes, 'server');
		this.#rtp(bytes, true);
	}

	/**
	 * The agent is connected, unless a pair is selected: the one the peer
	 * nominated last, whose answer is on its way, or else the best that
	 * has been answered
	 */
	settle() {
		if (this.#selected) return;
		let nominated: Pair | undefined;
		for (const pair of this.#nominating.values()) nominated = pair;
		if (nominated) {
			this.#select(nominated);
			return;
		}
		let best: Pair | null = null;
		for (const pair of this.#pairs.values())
			if (
				pair.writable &&
				(!best || this.#priority(pair) > this.#priority(best))
			)
				best = pair;
		if (best) this.#select(best);
	}

	/** RFC 8445 6.1.2.3, with G the controlling side's priority */
	#priority({ local, remote }: Pick<Pair, 'local' | 'remote'>): bigint {
		const controlling = this.#iceRole !== 'controlled';
		const g = BigInt(controlling ? local.priority : remote.priority);
		const d = BigInt(controlling ? remote.priority : local.priority);
		return (
			(1n << 32n) * (g < d ? g : d) + 2n * (g > d ? g : d) + (g > d ? 1n : 0n)
		);
	}

	#select(pair: Pair) {
		if (this.#selected === pair) return;
		if (this.#selected) this.#selected.nominated = false;
		this.#selected = pair;
		this.unanswered = null;
		this.#selectedChanges++;
		pair.nominated = true;
		this.#onSelect({ local: pair.local.line, remote: pair.remote.line });
	}

	/** a datagram for the stack, from `remote` to `local` */
	received(local: string, remote: string, bytes: Uint8Array) {
		const stun = readStun(bytes);
		const pair = this.#pair(local, remote, stun);
		if (!pair) return;
		if (stun) {
			if (stun.type === BINDING_REQUEST) {
				pair.requestsReceived++;
				if (stun.nominates) {
					this.#nominating.set(stun.transaction, pair);
					if (this.#nominating.size > 256)
						this.#nominating.delete(this.#nominating.keys().next().value!);
				}
			} else if (stun.type === BINDING_SUCCESS) {
				const asked = this.#asked.get(stun.transaction);
				if (!asked) return;
				this.#asked.delete(stun.transaction);
				const seconds = (performance.now() - asked.at) / 1000;
				asked.pair.responsesReceived++;
				asked.pair.totalRoundTripTime += seconds;
				asked.pair.currentRoundTripTime = seconds;
				asked.pair.state = 'succeeded';
				asked.pair.writable = true;
				if (asked.pair === this.#selected) this.unanswered = null;
				// this side nominated the pair, and the peer answered
				if (asked.nominates) this.#select(asked.pair);
			}
			return;
		}
		pair.packetsReceived++;
		pair.bytesReceived += bytes.length;
		pair.lastPacketReceivedTimestamp = Date.now();
		this.#dtls(bytes, 'client');
		this.#rtp(bytes, false);
	}

	/** what the payload types of the sections are now (their clocks, and which are sound) */
	payloads(kinds: Map<number, PayloadKind>) {
		for (const [pt, kind] of kinds) this.#payloads.set(pt, kind);
	}

	/** what went out or came in on an RTP stream (RTCP is left out, as Chrome leaves it out) */
	#rtp(bytes: Uint8Array, sent: boolean) {
		// RFC 7983: 128 to 191 is RTP or RTCP; RTCP's types are 192 to 223
		if (bytes.length < 12 || bytes[0] < 128 || bytes[0] > 191) return;
		if (bytes[1] >= 192 && bytes[1] <= 223) return;
		let header = 12 + (bytes[0] & 0x0f) * 4;
		if (bytes[0] & 0x10 && header + 4 <= bytes.length)
			header += 4 + readU16(bytes, header + 2) * 4;
		const tag = TAGS[this.#hello?.srtp ?? 7] ?? 16;
		const payload = bytes.length - header - tag;
		if (payload < 0) return;
		const pt = bytes[1] & 0x7f;
		const ssrc = readU32(bytes, 8);
		const kind = this.#payloads.get(pt);
		const now = Date.now();
		if (sent) {
			let count = this.#sentRtp.get(ssrc);
			if (!count) {
				count = { ssrc, pt: null, packets: 0, bytes: 0, header: 0, last: now };
				this.#sentRtp.set(ssrc, count);
			}
			count.packets++;
			count.bytes += payload;
			count.header += header;
			count.last = now;
			if (kind?.sound !== false) count.pt = pt;
			return;
		}
		const sequence = readU16(bytes, 2);
		let count = this.#receivedRtp.get(ssrc);
		if (!count) {
			count = {
				ssrc,
				pt: null,
				packets: 0,
				bytes: 0,
				header: 0,
				last: now,
				lost: 0,
				jitter: 0,
				highest: sequence,
				base: sequence,
				transit: null,
			};
			this.#receivedRtp.set(ssrc, count);
		}
		count.packets++;
		count.bytes += payload;
		count.header += header;
		count.last = now;
		if (kind?.sound !== false) count.pt = pt;
		// the sequence number extended past its wraps (RFC 3550 A.1, simplified)
		const near = count.highest & 0xffff;
		let delta = sequence - near;
		if (delta < -0x8000) delta += 0x10000;
		else if (delta > 0x8000) delta -= 0x10000;
		const extended = count.highest + delta;
		if (extended > count.highest) count.highest = extended;
		count.lost = count.highest - count.base + 1 - count.packets;
		// the jitter, on the payload's clock (RFC 3550 A.8), kept in seconds
		if (kind) {
			const transit = performance.now() / 1000 - readU32(bytes, 4) / kind.clock;
			if (count.transit !== null) {
				let d = Math.abs(transit - count.transit);
				// a jump of the RTP time (a new talkspurt's) is not jitter
				if (d > 1) d = 0;
				count.jitter! += (d - count.jitter!) / 16;
			}
			count.transit = transit;
		}
	}

	/** the RTP streams counted so far, by the side that sent them */
	rtp(): { sent: RtpCount[]; received: RtpCount[] } {
		const sent: RtpCount[] = [];
		for (const count of this.#sentRtp.values()) sent.push({ ...count });
		const received: RtpCount[] = [];
		for (const raw of this.#receivedRtp.values()) {
			const { highest: _h, base: _b, transit: _t, ...count } = raw;
			received.push(count);
		}
		return { sent, received };
	}

	/** the ServerHello tells the parameters, and its sender is the server */
	#dtls(bytes: Uint8Array, role: 'client' | 'server') {
		if (bytes[0] !== 22) return;
		const hello = readServerHello(bytes);
		if (!hello) return;
		this.#hello = hello;
		this.#dtlsRole = role;
	}

	report(): TransportReport {
		const pairs: Pair[] = [];
		const usedRemotes = new Set<Candidate>();
		for (const pair of this.#pairs.values()) {
			if (pair.listed) {
				pairs.push(pair);
				usedRemotes.add(pair.remote);
			}
		}
		const locals = new Array<CandidateReport>(this.#locals.length);
		for (let i = 0; i < this.#locals.length; i++) {
			locals[i] = copyCandidateReport(this.#locals[i]);
		}
		// a remote candidate is told with its pairs
		const remotes: CandidateReport[] = [];
		for (let i = 0; i < this.#remotes.length; i++) {
			const candidate = this.#remotes[i];
			if (usedRemotes.has(candidate)) {
				remotes.push(copyCandidateReport(candidate));
			}
		}
		const hello = this.#hello;
		const selected = this.#selected ? pairs.indexOf(this.#selected) : -1;
		const out: Record<string, unknown> = {
			locals,
			remotes,
			pairs: pairs.map((pair) => {
				const out: PairReport = {
					local: pair.local.id,
					remote: pair.remote.id,
					state: pair.state,
					nominated: pair.nominated,
					writable: pair.writable,
					priority: Number(this.#priority(pair)),
					bytesSent: pair.bytesSent,
					bytesReceived: pair.bytesReceived,
					packetsSent: pair.packetsSent,
					packetsReceived: pair.packetsReceived,
					requestsSent: pair.requestsSent,
					requestsReceived: pair.requestsReceived,
					responsesSent: pair.responsesSent,
					responsesReceived: pair.responsesReceived,
					consentRequestsSent: pair.consentRequestsSent,
					totalRoundTripTime: pair.totalRoundTripTime,
				};
				if (pair.currentRoundTripTime !== undefined)
					out.currentRoundTripTime = pair.currentRoundTripTime;
				if (pair.lastPacketSentTimestamp !== undefined)
					out.lastPacketSentTimestamp = pair.lastPacketSentTimestamp;
				if (pair.lastPacketReceivedTimestamp !== undefined)
					out.lastPacketReceivedTimestamp = pair.lastPacketReceivedTimestamp;
				return out;
			}),
			selected: selected < 0 ? null : selected,
			selectedChanges: this.#selectedChanges,
			iceRole: this.#iceRole,
			dtlsRole: this.#dtlsRole,
		};
		if (hello) {
			const v = hello.version;
			out.tlsVersion = HEX_UPPER_BYTE[(v >>> 8) & 255] + HEX_UPPER_BYTE[v & 255];
			out.dtlsCipher = CIPHERS[hello.cipher];
			if (hello.srtp !== null) out.srtpCipher = SRTP_PROFILES[hello.srtp];
		}
		return out as unknown as TransportReport;
	}
}

const HEX_UPPER_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_UPPER_BYTE[i] = '0123456789ABCDEF'[i >>> 4]! + '0123456789ABCDEF'[i & 15]!;

function isMdnsLocal(address: string): boolean {
	const len = address.length;
	return (
		len >= 6 &&
		address.charCodeAt(len - 6) === 46 &&
		address.charCodeAt(len - 5) === 108 &&
		address.charCodeAt(len - 4) === 111 &&
		address.charCodeAt(len - 3) === 99 &&
		address.charCodeAt(len - 2) === 97 &&
		address.charCodeAt(len - 1) === 108
	);
}
