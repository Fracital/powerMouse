// Upstream proxy tunneling for STomp's Wisp-backed transports:
// - SOCKS5 (socks5://, socks5h://): RFC 1928 + RFC 1929 username/password auth
// - SOCKS4 / SOCKS4a (socks4://, socks4a://): IPv4 and remote-DNS hostnames
// - HTTP CONNECT (http://): RFC 9110 CONNECT with optional Basic auth
// - HTTPS CONNECT (https://): TLS-in-TLS via outer rustls TLS stream + CONNECT
// - WireGuard (wireguard:// or WireGuardProxyConfig): wg-quick config parser
//   and pluggable WASM/bridge Wisp pipe hook (never leaks traffic unproxied)
//
// Sits on the Wisp packet pipe between epoxy and its Wisp carrier: epoxy keeps
// full end-to-end TLS (including Chrome's fingerprint and ECH), HTTP/1.1,
// HTTP/2, and WebSockets on top of the tunneled TCP streams. UDP streams are
// refused with CLOSE 0x48 on TCP-only proxies so QUIC/WebRTC never bypass the
// configured proxy.
import { encodeBase64 } from '../base64';
import type { WispPipe } from './wispWebTransport';

const WISP_CONNECT = 0x01;
const WISP_DATA = 0x02;
const WISP_CONTINUE = 0x03;
const WISP_CLOSE = 0x04;
const WISP_INFO = 0x05;

const STREAM_TCP = 0x01;
const STREAM_UDP = 0x02;

const CLOSE_NORMAL = 0x02;
const CLOSE_NET_ERR = 0x03;
const SOCKS5_GREETING_AUTH = new Uint8Array([0x05, 0x02, 0x00, 0x02]);
const SOCKS5_GREETING_NOAUTH = new Uint8Array([0x05, 0x01, 0x00]);
const CLOSE_UNREACHABLE = 0x42;
const CLOSE_TIMEOUT = 0x43;
const CLOSE_REFUSED = 0x44;
const CLOSE_BLOCKED = 0x48;

const MAX_HTTP_HEADER_BYTES = 16384;
const INITIAL_BUFFER_SIZE = 128;
const CONTINUE_BATCH = 64;
const MAX_WISP_DATA_CHUNK = 61440;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const EMPTY_BYTES = new Uint8Array(0);
function encodeAsciiOrUtf8(s: string): Uint8Array {
	const len = s.length;
	if (len === 0) return EMPTY_BYTES;
	if (len > 128) return textEncoder.encode(s);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c > 127) return textEncoder.encode(s);
		out[i] = c;
	}
	return out;
}

const ignore = () => {};
const BAD_HOST_RE = /[\r\n\s]/;

function isJsWs(c: number): boolean {
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		c === 160 ||
		c === 0xfeff ||
		(c >= 0x2000 && c <= 0x200a) ||
		c === 0x1680 ||
		c === 0x2028 ||
		c === 0x2029 ||
		c === 0x202f ||
		c === 0x205f ||
		c === 0x3000
	);
}

function parseHttpStatusCode(line: string): number {
	const len = line.length;
	if (len < 12) return -1;
	if (
		line.charCodeAt(0) !== 72 ||
		line.charCodeAt(1) !== 84 ||
		line.charCodeAt(2) !== 84 ||
		line.charCodeAt(3) !== 80 ||
		line.charCodeAt(4) !== 47 ||
		line.charCodeAt(5) !== 49 ||
		line.charCodeAt(6) !== 46
	)
		return -1;
	const minor = line.charCodeAt(7);
	if (minor !== 48 && minor !== 49) return -1;
	let i = 8;
	while (i < len && isJsWs(line.charCodeAt(i))) i++;
	if (i === 8 || i + 3 > len) return -1;
	const d0 = line.charCodeAt(i) - 48;
	const d1 = line.charCodeAt(i + 1) - 48;
	const d2 = line.charCodeAt(i + 2) - 48;
	if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9 || d2 < 0 || d2 > 9) return -1;
	if (i + 3 < len) {
		const next = line.charCodeAt(i + 3);
		if (
			(next >= 48 && next <= 57) ||
			(next >= 65 && next <= 90) ||
			(next >= 97 && next <= 122) ||
			next === 95
		)
			return -1;
	}
	return d0 * 100 + d1 * 10 + d2;
}

export interface TcpProxyConfig {
	type: 'socks5' | 'socks4' | 'socks4a' | 'http' | 'https';
	host: string;
	port: number;
	username?: string;
	password?: string;
}

export interface WireGuardProxyConfig {
	type: 'wireguard';
	/** base64-encoded 32-byte Curve25519 private key */
	privateKey: string;
	/** base64-encoded 32-byte peer Curve25519 public key */
	peerPublicKey: string;
	/** peer UDP endpoint (`host:port` or `[ipv6]:port`) */
	endpoint: string;
	/** tunnel interface IP/CIDR (e.g. `10.66.66.2/32`) */
	address: string;
	/** optional base64-encoded 32-byte preshared key */
	presharedKey?: string;
	/** optional DNS server IP inside the tunnel */
	dns?: string;
	/** optional tunnel MTU (default 1280) */
	mtu?: number;
	/** optional PersistentKeepalive interval in seconds */
	keepalive?: number;
	/**
	 * Optional ES module URL exporting `connect(config, openUdp)` that returns
	 * a `WispPipe` backed by a userspace WireGuard + TCP/IP stack (e.g.
	 * boringtun + smoltcp in WASM).
	 */
	module?: string;
	/** Optional Wisp bridge URL (`ws://` / `wss://`) fronting this WireGuard peer */
	bridge?: string;
}

export type UpstreamProxyConfig = TcpProxyConfig | WireGuardProxyConfig;

export interface RawByteStream {
	read: ReadableStream<Uint8Array>;
	write: WritableStream<Uint8Array>;
}

const DEFAULT_PORTS: Record<TcpProxyConfig['type'], number> = {
	socks5: 1080,
	socks4: 1080,
	socks4a: 1080,
	http: 8080,
	https: 443,
};

function isBase64Token(s: string): boolean {
	const len = s.length;
	if (len === 0 || len % 4 !== 0) return false;
	let end = len;
	if (s.charCodeAt(end - 1) === 61) {
		end--;
		if (end > 0 && s.charCodeAt(end - 1) === 61) end--;
	}
	if (end === 0) return false;
	for (let i = 0; i < end; i++) {
		const c = s.charCodeAt(i);
		if (!(
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 47
		)) {
			return false;
		}
	}
	return true;
}

function decodeBase64Len(b64: string): number {
	const cleaned = b64.trim();
	if (!isBase64Token(cleaned)) return -1;
	const len = cleaned.length;
	let pad = 0;
	if (cleaned.charCodeAt(len - 1) === 61) {
		pad = 1;
		if (cleaned.charCodeAt(len - 2) === 61) pad = 2;
	}
	return (len >> 2) * 3 - pad;
}

function validateWireGuard(cfg: WireGuardProxyConfig): WireGuardProxyConfig {
	if (decodeBase64Len(cfg.privateKey) !== 32)
		throw new TypeError('WireGuard privateKey must be 32-byte base64');
	if (decodeBase64Len(cfg.peerPublicKey) !== 32)
		throw new TypeError('WireGuard peerPublicKey must be 32-byte base64');
	if (cfg.presharedKey && decodeBase64Len(cfg.presharedKey) !== 32)
		throw new TypeError('WireGuard presharedKey must be 32-byte base64');
	if (!cfg.endpoint || !cfg.endpoint.includes(':'))
		throw new TypeError('WireGuard endpoint must be host:port');
	if (!cfg.address) throw new TypeError('WireGuard address is required');
	return cfg;
}

/**
 * Parse a standard `wg-quick` INI configuration (`[Interface]` / `[Peer]`)
 * into a validated `WireGuardProxyConfig`.
 */
export function parseWireGuardConfig(ini: string): WireGuardProxyConfig {
	let section = '';
	const iface: Record<string, string> = Object.create(null);
	const peer: Record<string, string> = Object.create(null);
	const iniLen = ini.length;
	let lineStart = 0;
	while (lineStart <= iniLen) {
		const nl = ini.indexOf('\n', lineStart);
		const rawEnd = nl === -1 ? iniLen : nl;
		const lineEnd =
			rawEnd > lineStart && ini.charCodeAt(rawEnd - 1) === 13
				? rawEnd - 1
				: rawEnd;
		const rawLine = ini.slice(lineStart, lineEnd);
		lineStart = nl === -1 ? iniLen + 1 : nl + 1;
		const hashAt = rawLine.indexOf('#');
		const semiAt = rawLine.indexOf(';');
		let cut = rawLine.length;
		if (hashAt !== -1 && hashAt < cut) cut = hashAt;
		if (semiAt !== -1 && semiAt < cut) cut = semiAt;
		const line = (
			cut === rawLine.length ? rawLine : rawLine.slice(0, cut)
		).trim();
		if (!line) continue;
		if (line.startsWith('[') && line.endsWith(']')) {
			section = line.slice(1, -1).trim().toLowerCase();
			continue;
		}
		const eq = line.indexOf('=');
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim().toLowerCase();
		const val = line.slice(eq + 1).trim();
		if (section === 'interface') iface[key] = val;
		else if (section === 'peer') peer[key] = val;
	}
	const rawAddr = iface.address ?? '';
	const addrComma = rawAddr.indexOf(',');
	const address = (
		addrComma === -1 ? rawAddr : rawAddr.slice(0, addrComma)
	).trim();
	const dns = iface.dns
		? (() => {
				const c = iface.dns.indexOf(',');
				return (c === -1 ? iface.dns : iface.dns.slice(0, c)).trim();
			})()
		: undefined;
	const mtu = iface.mtu ? Number(iface.mtu) : undefined;
	const keepalive = peer.persistentkeepalive
		? Number(peer.persistentkeepalive)
		: undefined;
	const wg: WireGuardProxyConfig = {
		type: 'wireguard',
		privateKey: iface.privatekey ?? '',
		peerPublicKey: peer.publickey ?? '',
		endpoint: peer.endpoint ?? '',
		address,
	};
	if (peer.presharedkey) wg.presharedKey = peer.presharedkey;
	if (dns) wg.dns = dns;
	if (Number.isFinite(mtu) && mtu! > 0) wg.mtu = mtu;
	if (Number.isFinite(keepalive) && keepalive! > 0) wg.keepalive = keepalive;
	return validateWireGuard(wg);
}

function safeDecodeComponent(value: string): string {
	if (!value.includes('%')) return value;
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/**
 * Parse a proxy URL string (`socks5://`, `socks5h://`, `socks4://`,
 * `socks4a://`, `http://`, `https://`, `wireguard://`) or structured
 * `UpstreamProxyConfig` into a normalized config object.
 */
function stripBrackets(host: string): string {
	const len = host.length;
	if (len === 0) return host;
	const a = host.charCodeAt(0) === 91 ? 1 : 0;
	const b = len > a && host.charCodeAt(len - 1) === 93 ? len - 1 : len;
	return a === 0 && b === len ? host : host.slice(a, b);
}

export function parseProxyConfig(
	input: string | UpstreamProxyConfig,
): UpstreamProxyConfig {
	if (typeof input !== 'string') {
		if (input.type === 'wireguard') return validateWireGuard({ ...input });
		const host = stripBrackets(input.host.trim());
		if (!host) throw new TypeError('Proxy host is required');
		const rawPort = input.port as unknown;
		const port =
			rawPort === undefined || rawPort === null || rawPort === ''
				? DEFAULT_PORTS[input.type]
				: Number(rawPort);
		if (!Number.isInteger(port) || port < 1 || port > 65535)
			throw new RangeError(`Invalid proxy port: ${input.port}`);
		return { ...input, host, port };
	}

	const trimmed = input.trim();
	if (
		trimmed.length >= 11 &&
		trimmed.charCodeAt(0) === 91 &&
		trimmed.charCodeAt(10) === 93 &&
		(trimmed.charCodeAt(1) | 32) === 105 &&
		(trimmed.charCodeAt(2) | 32) === 110 &&
		(trimmed.charCodeAt(3) | 32) === 116 &&
		(trimmed.charCodeAt(4) | 32) === 101 &&
		(trimmed.charCodeAt(5) | 32) === 114 &&
		(trimmed.charCodeAt(6) | 32) === 102 &&
		(trimmed.charCodeAt(7) | 32) === 97 &&
		(trimmed.charCodeAt(8) | 32) === 99 &&
		(trimmed.charCodeAt(9) | 32) === 101
	)
		return parseWireGuardConfig(trimmed);

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new TypeError(`Invalid proxy URL: ${input}`);
	}
	const scheme = parsed.protocol.slice(0, -1);
	if (scheme === 'wireguard' || scheme === 'wg') {
		const params = parsed.searchParams;
		const host = stripBrackets(parsed.hostname);
		const port = parsed.port || '51820';
		const endpoint = host.includes(':')
			? `[${host}]:${port}`
			: `${host}:${port}`;
		const mtu = params.get('mtu') ? Number(params.get('mtu')) : undefined;
		const keepalive = params.get('keepalive')
			? Number(params.get('keepalive'))
			: undefined;
		const wgCfg: Parameters<typeof validateWireGuard>[0] = {
			type: 'wireguard',
			privateKey:
				params.get('privateKey') ??
				params.get('private_key') ??
				safeDecodeComponent(parsed.username || ''),
			peerPublicKey:
				params.get('publicKey') ??
				params.get('peerPublicKey') ??
				params.get('public_key') ??
				'',
			endpoint,
			address: params.get('address') ?? '10.0.0.2/32',
		};
		const presharedKey = params.get('presharedKey') ?? params.get('psk');
		if (presharedKey) wgCfg.presharedKey = presharedKey;
		const dns = params.get('dns');
		if (dns) wgCfg.dns = dns;
		if (Number.isFinite(mtu) && mtu! > 0) wgCfg.mtu = mtu;
		if (Number.isFinite(keepalive) && keepalive! > 0)
			wgCfg.keepalive = keepalive;
		const modulePath = params.get('module');
		if (modulePath) wgCfg.module = modulePath;
		const bridge = params.get('bridge');
		if (bridge) wgCfg.bridge = bridge;
		return validateWireGuard(wgCfg);
	}

	let type: TcpProxyConfig['type'] | undefined;
	switch (scheme) {
		case 'socks5':
		case 'socks5h':
		case 'socks':
			type = 'socks5';
			break;
		case 'socks4':
			type = 'socks4';
			break;
		case 'socks4a':
			type = 'socks4a';
			break;
		case 'http':
			type = 'http';
			break;
		case 'https':
			type = 'https';
			break;
	}
	if (!type) throw new TypeError(`Unsupported proxy scheme: ${scheme}`);
	const host = stripBrackets(parsed.hostname);
	if (!host) throw new TypeError(`Proxy URL missing hostname: ${input}`);
	const port = parsed.port ? Number(parsed.port) : DEFAULT_PORTS[type];
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new RangeError(`Invalid proxy port in URL: ${input}`);
	const username = parsed.username
		? safeDecodeComponent(parsed.username)
		: undefined;
	const password = parsed.password
		? safeDecodeComponent(parsed.password)
		: undefined;
	const out: {
		type: typeof type;
		host: string;
		port: number;
		username?: string;
		password?: string;
	} = {
		type,
		host,
		port,
	};
	if (username !== undefined) out.username = username;
	if (password !== undefined) out.password = password;
	return out;
}

// ---------------------------------------------------------------------------
// Wire-level packet helpers
// ---------------------------------------------------------------------------

function readU32LE(buf: Uint8Array, offset: number): number {
	return (
		(buf[offset] |
			(buf[offset + 1] << 8) |
			(buf[offset + 2] << 16) |
			(buf[offset + 3] << 24)) >>>
		0
	);
}

function writeU32LE(buf: Uint8Array, offset: number, val: number): void {
	buf[offset] = val & 0xff;
	buf[offset + 1] = (val >>> 8) & 0xff;
	buf[offset + 2] = (val >>> 16) & 0xff;
	buf[offset + 3] = (val >>> 24) & 0xff;
}

function readU16LE(buf: Uint8Array, offset: number): number {
	return buf[offset] | (buf[offset + 1] << 8);
}

function writeU16LE(buf: Uint8Array, offset: number, val: number): void {
	buf[offset] = val & 0xff;
	buf[offset + 1] = (val >>> 8) & 0xff;
}

function makeWispPacket(
	type: number,
	streamId: number,
	payload: Uint8Array,
): Uint8Array {
	const out = new Uint8Array(5 + payload.byteLength);
	out[0] = type;
	writeU32LE(out, 1, streamId);
	out.set(payload, 5);
	return out;
}

function makeConnectPacket(
	streamId: number,
	streamType: number,
	host: string,
	port: number,
): Uint8Array {
	const hb = encodeAsciiOrUtf8(host);
	const payload = new Uint8Array(3 + hb.byteLength);
	payload[0] = streamType;
	writeU16LE(payload, 1, port);
	payload.set(hb, 3);
	return makeWispPacket(WISP_CONNECT, streamId, payload);
}

function makeClosePacket(streamId: number, reason: number): Uint8Array {
	const out = new Uint8Array(6);
	out[0] = WISP_CLOSE;
	writeU32LE(out, 1, streamId);
	out[5] = reason;
	return out;
}

function makeContinuePacket(streamId: number, remaining: number): Uint8Array {
	const payload = new Uint8Array(4);
	writeU32LE(payload, 0, remaining);
	return makeWispPacket(WISP_CONTINUE, streamId, payload);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	if (
		bytes.byteOffset === 0 &&
		bytes.byteLength === bytes.buffer.byteLength &&
		bytes.buffer instanceof ArrayBuffer
	) {
		return bytes.buffer;
	}
	return bytes.slice().buffer;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	if (a.byteLength === 0) return b;
	if (b.byteLength === 0) return a;
	const out = new Uint8Array(a.byteLength + b.byteLength);
	out.set(a, 0);
	out.set(b, a.byteLength);
	return out;
}

function parseIPv4(host: string): Uint8Array | null {
	const len = host.length;
	const out = new Uint8Array(4);
	let pos = 0;
	for (let i = 0; i < 4; i++) {
		let digits = 0;
		let val = 0;
		while (pos < len) {
			const c = host.charCodeAt(pos);
			if (c < 48 || c > 57) break;
			if (++digits > 3) return null;
			val = val * 10 + (c - 48);
			pos++;
		}
		if (digits === 0 || val > 255) return null;
		out[i] = val;
		if (i < 3) {
			if (pos >= len || host.charCodeAt(pos) !== 46) return null;
			pos++;
		}
	}
	return pos === len ? out : null;
}

function hexVal(c: number): number {
	if (c >= 48 && c <= 57) return c - 48;
	if (c >= 97 && c <= 102) return c - 87;
	if (c >= 65 && c <= 70) return c - 55;
	return -1;
}

function parseIPv6(host: string): Uint8Array | null {
	const len = host.length;
	let start = 0;
	let end = len;
	if (
		len >= 2 &&
		host.charCodeAt(0) === 91 &&
		host.charCodeAt(len - 1) === 93
	) {
		start = 1;
		end = len - 1;
	}
	if (end - start < 2) return null;
	const out = new Uint8Array(16);
	let byteIdx = 0;
	let compressIdx = -1;
	let hasColon = false;
	let i = start;
	if (host.charCodeAt(i) === 58) {
		if (i + 1 >= end || host.charCodeAt(i + 1) !== 58) return null;
		compressIdx = 0;
		hasColon = true;
		i += 2;
		if (i === end) return out;
	}
	while (i < end) {
		let digits = 0;
		let val = 0;
		while (i < end) {
			const c = host.charCodeAt(i);
			if (c === 58) break;
			const h = hexVal(c);
			if (h < 0 || ++digits > 4) return null;
			val = (val << 4) | h;
			i++;
		}
		if (digits === 0 || byteIdx >= 16) return null;
		out[byteIdx++] = (val >>> 8) & 0xff;
		out[byteIdx++] = val & 0xff;
		if (i === end) break;
		hasColon = true;
		i++;
		if (i === end) return null;
		if (host.charCodeAt(i) === 58) {
			if (compressIdx !== -1) return null;
			compressIdx = byteIdx;
			i++;
			if (i === end) break;
			if (host.charCodeAt(i) === 58) return null;
		}
	}
	if (!hasColon) return null;
	if (compressIdx === -1) return byteIdx === 16 ? out : null;
	if (byteIdx >= 16) return null;
	const tail = byteIdx - compressIdx;
	if (byteIdx < 16 && tail > 0) {
		out.copyWithin(16 - tail, compressIdx, byteIdx);
		out.fill(0, compressIdx, 16 - tail);
	}
	return out;
}

function base64Ascii(str: string): string {
	return encodeBase64(encodeAsciiOrUtf8(str));
}

// ---------------------------------------------------------------------------
// Per-stream proxy handshake state machines (SOCKS5, SOCKS4/4a, HTTP CONNECT)
// ---------------------------------------------------------------------------

interface HandshakeResult {
	/** bytes to send to the proxy server now */
	send?: Uint8Array[];
	/** handshake succeeded; trailing bytes (if any) belong to the target stream */
	ready?: boolean;
	trailing?: Uint8Array;
	/** handshake failed with this Wisp close reason */
	failReason?: number;
}

interface ProxyHandshake {
	initial(): Uint8Array;
	feed(chunk: Uint8Array): HandshakeResult;
}

function mapSocks5Reply(rep: number): number {
	switch (rep) {
		case 0x02:
			return CLOSE_BLOCKED;
		case 0x03:
		case 0x04:
			return CLOSE_UNREACHABLE;
		case 0x05:
			return CLOSE_REFUSED;
		case 0x06:
			return CLOSE_TIMEOUT;
		default:
			return CLOSE_NET_ERR;
	}
}

function createSocks5Handshake(
	proxy: TcpProxyConfig,
	targetHost: string,
	targetPort: number,
): ProxyHandshake {
	const hasAuth = proxy.username !== undefined || proxy.password !== undefined;
	let stage: 'greeting' | 'auth' | 'connect' = 'greeting';
	let buf: Uint8Array = EMPTY_BYTES;

	function buildConnectCmd(): Uint8Array {
		const ipv4 = parseIPv4(targetHost);
		const ipv6 = ipv4 ? null : parseIPv6(targetHost);
		let addr: Uint8Array;
		let atyp: number;
		if (ipv4) {
			atyp = 0x01;
			addr = ipv4;
		} else if (ipv6) {
			atyp = 0x04;
			addr = ipv6;
		} else {
			atyp = 0x03;
			const hb = encodeAsciiOrUtf8(targetHost);
			if (hb.byteLength > 255) throw new RangeError('SOCKS5 hostname too long');
			addr = new Uint8Array(1 + hb.byteLength);
			addr[0] = hb.byteLength;
			addr.set(hb, 1);
		}
		const out = new Uint8Array(4 + addr.byteLength + 2);
		out[0] = 0x05;
		out[1] = 0x01; // CONNECT
		out[2] = 0x00;
		out[3] = atyp;
		out.set(addr, 4);
		out[4 + addr.byteLength] = (targetPort >>> 8) & 0xff;
		out[5 + addr.byteLength] = targetPort & 0xff;
		return out;
	}

	function buildAuthMsg(): Uint8Array {
		const ub = encodeAsciiOrUtf8(proxy.username ?? '');
		const pb = encodeAsciiOrUtf8(proxy.password ?? '');
		if (ub.byteLength > 255 || pb.byteLength > 255)
			throw new RangeError('SOCKS5 credentials too long');
		const out = new Uint8Array(3 + ub.byteLength + pb.byteLength);
		out[0] = 0x01;
		out[1] = ub.byteLength;
		out.set(ub, 2);
		out[2 + ub.byteLength] = pb.byteLength;
		out.set(pb, 3 + ub.byteLength);
		return out;
	}

	return {
		initial() {
			return hasAuth ? SOCKS5_GREETING_AUTH : SOCKS5_GREETING_NOAUTH;
		},
		feed(chunk: Uint8Array): HandshakeResult {
			buf = concatBytes(buf, chunk);
			if (stage === 'greeting') {
				if (buf.byteLength < 2) return {};
				if (buf[0] !== 0x05) return { failReason: CLOSE_NET_ERR };
				const method = buf[1];
				buf = buf.subarray(2);
				if (method === 0x00) {
					stage = 'connect';
					return { send: [buildConnectCmd()] };
				}
				if (method === 0x02 && hasAuth) {
					stage = 'auth';
					return { send: [buildAuthMsg()] };
				}
				return { failReason: CLOSE_BLOCKED };
			}
			if (stage === 'auth') {
				if (buf.byteLength < 2) return {};
				if (buf[0] !== 0x01 || buf[1] !== 0x00)
					return { failReason: CLOSE_BLOCKED };
				buf = buf.subarray(2);
				stage = 'connect';
				return { send: [buildConnectCmd()] };
			}
			// stage === 'connect'
			if (buf.byteLength < 4) return {};
			if (buf[0] !== 0x05) return { failReason: CLOSE_NET_ERR };
			const rep = buf[1];
			const atyp = buf[3];
			let needed: number;
			if (atyp === 0x01) needed = 4 + 4 + 2;
			else if (atyp === 0x04) needed = 4 + 16 + 2;
			else if (atyp === 0x03) {
				if (buf.byteLength < 5) return {};
				needed = 4 + 1 + buf[4] + 2;
			} else {
				return { failReason: CLOSE_NET_ERR };
			}
			if (buf.byteLength < needed) return {};
			if (rep !== 0x00) return { failReason: mapSocks5Reply(rep) };
			const trailing = buf.subarray(needed);
			buf = EMPTY_BYTES;
			return { ready: true, trailing };
		},
	};
}

function createSocks4Handshake(
	proxy: TcpProxyConfig,
	targetHost: string,
	targetPort: number,
): ProxyHandshake {
	let buf: Uint8Array = EMPTY_BYTES;
	return {
		initial() {
			const ipv4 = parseIPv4(targetHost);
			const userBytes = encodeAsciiOrUtf8(proxy.username ?? '');
			if (ipv4) {
				const out = new Uint8Array(8 + userBytes.byteLength + 1);
				out[0] = 0x04;
				out[1] = 0x01; // CONNECT
				out[2] = (targetPort >>> 8) & 0xff;
				out[3] = targetPort & 0xff;
				out.set(ipv4, 4);
				out.set(userBytes, 8);
				out[8 + userBytes.byteLength] = 0x00;
				return out;
			}
			// SOCKS4a: 0.0.0.1 + NUL-terminated hostname
			const hostBytes = encodeAsciiOrUtf8(targetHost);
			const out = new Uint8Array(
				8 + userBytes.byteLength + 1 + hostBytes.byteLength + 1,
			);
			out[0] = 0x04;
			out[1] = 0x01;
			out[2] = (targetPort >>> 8) & 0xff;
			out[3] = targetPort & 0xff;
			out[4] = 0;
			out[5] = 0;
			out[6] = 0;
			out[7] = 1;
			out.set(userBytes, 8);
			out[8 + userBytes.byteLength] = 0x00;
			out.set(hostBytes, 9 + userBytes.byteLength);
			out[9 + userBytes.byteLength + hostBytes.byteLength] = 0x00;
			return out;
		},
		feed(chunk: Uint8Array): HandshakeResult {
			buf = concatBytes(buf, chunk);
			if (buf.byteLength < 8) return {};
			const status = buf[1];
			if (status !== 0x5a) return { failReason: CLOSE_REFUSED };
			const trailing = buf.subarray(8);
			buf = EMPTY_BYTES;
			return { ready: true, trailing };
		},
	};
}

export function buildHttpConnectRequest(
	proxy: TcpProxyConfig,
	targetHost: string,
	targetPort: number,
): Uint8Array {
	const host = stripBrackets(targetHost);
	if (!host || BAD_HOST_RE.test(host)) {
		throw new TypeError('Invalid CONNECT target host');
	}
	if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
		throw new RangeError(`Invalid CONNECT target port: ${targetPort}`);
	}
	const authority = host.includes(':')
		? `[${host}]:${targetPort}`
		: `${host}:${targetPort}`;
	let req = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
	if (proxy.username !== undefined || proxy.password !== undefined) {
		const token = base64Ascii(
			`${proxy.username ?? ''}:${proxy.password ?? ''}`,
		);
		req += `Proxy-Authorization: Basic ${token}\r\n`;
	}
	req += '\r\n';
	return encodeAsciiOrUtf8(req);
}

function findHeaderEnd(buf: Uint8Array): number {
	const limit = buf.byteLength - 3;
	let i = 0;
	while (i < limit) {
		const cr = buf.indexOf(13, i);
		if (cr === -1 || cr >= limit) return -1;
		if (buf[cr + 1] === 10 && buf[cr + 2] === 13 && buf[cr + 3] === 10) {
			return cr + 4;
		}
		i = cr + 1;
	}
	return -1;
}

function createHttpConnectHandshake(
	proxy: TcpProxyConfig,
	targetHost: string,
	targetPort: number,
): ProxyHandshake {
	let buf: Uint8Array = EMPTY_BYTES;
	return {
		initial() {
			return buildHttpConnectRequest(proxy, targetHost, targetPort);
		},
		feed(chunk: Uint8Array): HandshakeResult {
			buf = concatBytes(buf, chunk);
			if (buf.byteLength > MAX_HTTP_HEADER_BYTES)
				return { failReason: CLOSE_NET_ERR };
			const end = findHeaderEnd(buf);
			if (end < 0) return {};
			const headerText = textDecoder.decode(buf.subarray(0, end));
			const crlf = headerText.indexOf('\r\n');
			const statusLine = crlf === -1 ? headerText : headerText.slice(0, crlf);
			const code = parseHttpStatusCode(statusLine);
			if (code < 0) return { failReason: CLOSE_NET_ERR };
			if (code < 200 || code > 299) {
				if (code === 403 || code === 407) return { failReason: CLOSE_BLOCKED };
				if (code === 502 || code === 504)
					return { failReason: CLOSE_UNREACHABLE };
				return { failReason: CLOSE_REFUSED };
			}
			const trailing = buf.subarray(end);
			buf = EMPTY_BYTES;
			return { ready: true, trailing };
		},
	};
}

function makeHandshake(
	proxy: TcpProxyConfig,
	targetHost: string,
	targetPort: number,
): ProxyHandshake {
	if (proxy.type === 'socks5')
		return createSocks5Handshake(proxy, targetHost, targetPort);
	if (proxy.type === 'socks4' || proxy.type === 'socks4a')
		return createSocks4Handshake(proxy, targetHost, targetPort);
	return createHttpConnectHandshake(proxy, targetHost, targetPort);
}

// ---------------------------------------------------------------------------
// 1. Wisp pipe wrapper for SOCKS5 / SOCKS4 / SOCKS4a / HTTP CONNECT
// ---------------------------------------------------------------------------

interface TunnelStreamState {
	handshake: ProxyHandshake;
	pendingClientData: Uint8Array[];
}

/**
 * Wrap a raw Wisp carrier pipe so every TCP CONNECT from epoxy is tunneled
 * through a SOCKS5, SOCKS4/4a, or HTTP CONNECT proxy. UDP streams are closed
 * with 0x48 so traffic never leaks around the proxy.
 */
export function wrapWispPipeWithProxy(
	inner: WispPipe,
	proxy: TcpProxyConfig,
): WispPipe {
	const innerWriter = inner.write.getWriter();
	const handshaking = new Map<number, TunnelStreamState>();
	let toClientController!: ReadableStreamDefaultController<ArrayBuffer>;
	let reader: ReadableStreamDefaultReader<ArrayBuffer> | null = null;

	const pushToClient = (pkt: Uint8Array) => {
		try {
			toClientController.enqueue(toArrayBuffer(pkt));
		} catch {
			// client stream closed
		}
	};

	const read = new ReadableStream<ArrayBuffer>({
		start(controller) {
			toClientController = controller;
			const r = inner.read.getReader();
			reader = r;
			(async () => {
				try {
					for (;;) {
						const { value, done } = await r.read();
						if (done) {
							try {
								controller.close();
							} catch {
								// ignore
							}
							break;
						}
						// Hot path: when no stream is mid-handshake, pass ArrayBuffer
						// straight to epoxy with zero view allocation or Map lookup
						if (handshaking.size === 0) {
							controller.enqueue(value);
							continue;
						}
						const pkt = new Uint8Array(value);
						if (pkt.byteLength < 5) {
							controller.enqueue(value);
							continue;
						}
						const type = pkt[0];
						const streamId = readU32LE(pkt, 1);
						const state = handshaking.get(streamId);
						if (!state) {
							controller.enqueue(value);
							continue;
						}

						if (type === WISP_CLOSE) {
							handshaking.delete(streamId);
							controller.enqueue(value);
							continue;
						}
						if (type === WISP_CONTINUE) {
							controller.enqueue(value);
							continue;
						}
						if (type === WISP_DATA) {
							const payload = pkt.subarray(5);
							let res: HandshakeResult;
							try {
								res = state.handshake.feed(payload);
							} catch {
								handshaking.delete(streamId);
								await innerWriter
									.write(makeClosePacket(streamId, CLOSE_NORMAL))
									.catch(ignore);
								pushToClient(makeClosePacket(streamId, CLOSE_NET_ERR));
								continue;
							}
							if (res.send) {
								for (const msg of res.send) {
									await innerWriter.write(
										makeWispPacket(WISP_DATA, streamId, msg),
									);
								}
							}
							if (res.failReason !== undefined) {
								handshaking.delete(streamId);
								await innerWriter
									.write(makeClosePacket(streamId, CLOSE_NORMAL))
									.catch(ignore);
								pushToClient(makeClosePacket(streamId, res.failReason));
								continue;
							}
							if (res.ready) {
								if (res.trailing && res.trailing.byteLength > 0) {
									pushToClient(
										makeWispPacket(WISP_DATA, streamId, res.trailing),
									);
								}
								while (
									state.pendingClientData.length > 0 &&
									handshaking.get(streamId) === state
								) {
									const batch = state.pendingClientData;
									state.pendingClientData = [];
									for (let i = 0; i < batch.length; i++) {
										if (handshaking.get(streamId) !== state) break;
										await innerWriter.write(
											makeWispPacket(WISP_DATA, streamId, batch[i]),
										);
									}
								}
								if (handshaking.get(streamId) === state) {
									handshaking.delete(streamId);
								}
							}
						}
					}
				} catch (error) {
					try {
						controller.error(error);
					} catch {
						// ignore
					}
				} finally {
					handshaking.clear();
					r.releaseLock();
					reader = null;
				}
			})();
		},
		cancel(reason) {
			handshaking.clear();
			return reader ? reader.cancel(reason) : inner.read.cancel(reason);
		},
	});

	const write = new WritableStream<Uint8Array>({
		async write(chunk) {
			if (chunk.byteLength < 5) {
				await innerWriter.write(chunk);
				return;
			}
			const type = chunk[0];
			// Hot path: once no streams are handshaking, DATA packets pass straight
			// through with zero DataView allocation or Map lookup
			if (type === WISP_DATA && handshaking.size === 0) {
				await innerWriter.write(chunk);
				return;
			}
			const streamId = readU32LE(chunk, 1);

			if (type === WISP_CONNECT && chunk.byteLength >= 8) {
				const streamType = chunk[5];
				const targetPort = readU16LE(chunk, 6);
				const targetHost = textDecoder.decode(chunk.subarray(8));
				if (streamType === STREAM_UDP) {
					// Never leak UDP around a TCP-only proxy.
					pushToClient(makeClosePacket(streamId, CLOSE_BLOCKED));
					return;
				}
				if (streamType === STREAM_TCP) {
					const handshake = makeHandshake(proxy, targetHost, targetPort);
					let initial: Uint8Array;
					try {
						initial = handshake.initial();
					} catch {
						pushToClient(makeClosePacket(streamId, CLOSE_NET_ERR));
						return;
					}
					handshaking.set(streamId, {
						handshake,
						pendingClientData: [],
					});
					await Promise.all([
						innerWriter.write(
							makeConnectPacket(streamId, STREAM_TCP, proxy.host, proxy.port),
						),
						innerWriter.write(makeWispPacket(WISP_DATA, streamId, initial)),
					]);
					return;
				}
			}

			if (type === WISP_DATA) {
				const state = handshaking.get(streamId);
				if (state) {
					state.pendingClientData.push(chunk.subarray(5).slice());
					return;
				}
			}

			if (type === WISP_CLOSE) {
				handshaking.delete(streamId);
			}

			await innerWriter.write(chunk);
		},
		close() {
			handshaking.clear();
			return innerWriter.close();
		},
		abort(reason) {
			handshaking.clear();
			return innerWriter.abort(reason);
		},
	});

	return { read, write };
}

// ---------------------------------------------------------------------------
// 2. Virtual Wisp pipe for HTTPS CONNECT proxies (TLS-in-TLS)
// ---------------------------------------------------------------------------

interface HttpsStream {
	reader: ReadableStreamDefaultReader<Uint8Array> | null;
	writer: WritableStreamDefaultWriter<Uint8Array> | null;
	pending: Uint8Array[];
	receivedSinceContinue: number;
	closed: boolean;
}

/**
 * Create a virtual Wisp v1 pipe for an `https://` proxy: every inner Wisp TCP
 * CONNECT opens an outer TLS stream to `proxy.host:proxy.port` via `openTls`
 * (backed by epoxy's rustls `connect_tls`), sends HTTP CONNECT, and bridges
 * decrypted inner bytes <-> Wisp DATA packets so epoxy performs full
 * TLS-in-TLS to the destination.
 */
export function createHttpsProxyWispPipe(
	openTls: (host: string, port: number) => Promise<RawByteStream>,
	proxy: TcpProxyConfig,
): WispPipe {
	const streams = new Map<number, HttpsStream>();
	let toClient!: ReadableStreamDefaultController<ArrayBuffer>;

	const push = (pkt: Uint8Array) => {
		try {
			toClient.enqueue(toArrayBuffer(pkt));
		} catch {
			// closed
		}
	};

	const closeStream = (st: HttpsStream) => {
		st.closed = true;
		st.pending.length = 0;
		st.reader?.cancel().catch(ignore);
		st.writer?.close().catch(ignore);
	};

	const closeAll = () => {
		for (const st of streams.values()) {
			try {
				closeStream(st);
			} catch {
				// isolate stream teardown failure
			}
		}
		streams.clear();
	};

	const read = new ReadableStream<ArrayBuffer>({
		start(controller) {
			toClient = controller;
			// Wisp v1 server handshake: initial CONTINUE(0, 128)
			push(makeContinuePacket(0, INITIAL_BUFFER_SIZE));
		},
		cancel() {
			closeAll();
		},
	});

	const write = new WritableStream<Uint8Array>({
		async write(chunk) {
			if (chunk.byteLength < 5) return;
			const type = chunk[0];
			const streamId = readU32LE(chunk, 1);

			if (type === WISP_INFO) return;

			if (type === WISP_CONNECT && chunk.byteLength >= 8) {
				const streamType = chunk[5];
				const targetPort = readU16LE(chunk, 6);
				const targetHost = textDecoder.decode(chunk.subarray(8));
				if (streamType !== STREAM_TCP) {
					push(makeClosePacket(streamId, CLOSE_BLOCKED));
					return;
				}
				const state: HttpsStream = {
					reader: null,
					writer: null,
					pending: [],
					receivedSinceContinue: 0,
					closed: false,
				};
				streams.set(streamId, state);
				void (async () => {
					let tls: RawByteStream;
					try {
						tls = await openTls(proxy.host, proxy.port);
					} catch {
						if (!state.closed) {
							state.closed = true;
							streams.delete(streamId);
							push(makeClosePacket(streamId, CLOSE_UNREACHABLE));
						}
						return;
					}
					if (state.closed) {
						tls.write.close().catch(ignore);
						tls.read.cancel().catch(ignore);
						return;
					}
					const writer = tls.write.getWriter();
					const reader = tls.read.getReader();
					state.reader = reader;
					let readerDone = false;
					const handshake = createHttpConnectHandshake(
						proxy,
						targetHost,
						targetPort,
					);
					try {
						await writer.write(handshake.initial());
						let established = false;
						for (;;) {
							const { value, done } = await reader.read();
							if (done) readerDone = true;
							if (done || state.closed) {
								if (!established && !state.closed) {
									state.closed = true;
									streams.delete(streamId);
									push(makeClosePacket(streamId, CLOSE_NET_ERR));
								} else if (!state.closed) {
									state.closed = true;
									streams.delete(streamId);
									push(makeClosePacket(streamId, CLOSE_NORMAL));
								}
								break;
							}
							if (!established) {
								const res = handshake.feed(value);
								if (res.failReason !== undefined) {
									state.closed = true;
									streams.delete(streamId);
									push(makeClosePacket(streamId, res.failReason));
									break;
								}
								if (res.ready) {
									established = true;
									if (res.trailing && res.trailing.byteLength > 0) {
										push(makeWispPacket(WISP_DATA, streamId, res.trailing));
									}
									while (state.pending.length > 0 && !state.closed) {
										const batch = state.pending;
										state.pending = [];
										for (let i = 0; i < batch.length && !state.closed; i++) {
											await writer.write(batch[i]);
										}
									}
									if (!state.closed) state.writer = writer;
								}
							} else if (value.byteLength <= MAX_WISP_DATA_CHUNK) {
								push(makeWispPacket(WISP_DATA, streamId, value));
							} else {
								for (
									let off = 0;
									off < value.byteLength;
									off += MAX_WISP_DATA_CHUNK
								) {
									push(
										makeWispPacket(
											WISP_DATA,
											streamId,
											value.subarray(
												off,
												Math.min(off + MAX_WISP_DATA_CHUNK, value.byteLength),
											),
										),
									);
								}
							}
						}
					} catch {
						if (!state.closed) {
							state.closed = true;
							streams.delete(streamId);
							push(makeClosePacket(streamId, CLOSE_NET_ERR));
						}
					} finally {
						state.reader = null;
						state.writer = null;
						if (!readerDone) reader.cancel().catch(ignore);
						else reader.releaseLock();
						writer.close().catch(ignore);
					}
				})();
				return;
			}

			if (type === WISP_DATA) {
				const state = streams.get(streamId);
				if (!state || state.closed) return;
				const data = chunk.subarray(5).slice();
				if (state.writer) {
					await state.writer.write(data).catch(ignore);
				} else {
					state.pending.push(data);
				}
				if (++state.receivedSinceContinue >= CONTINUE_BATCH) {
					state.receivedSinceContinue = 0;
					push(makeContinuePacket(streamId, INITIAL_BUFFER_SIZE));
				}
				return;
			}

			if (type === WISP_CLOSE) {
				const state = streams.get(streamId);
				if (!state) return;
				streams.delete(streamId);
				closeStream(state);
			}
		},
		close() {
			closeAll();
		},
		abort() {
			closeAll();
		},
	});

	return { read, write };
}

// ---------------------------------------------------------------------------
// 3. WireGuard Wisp pipe loader (pluggable WASM module or bridge)
// ---------------------------------------------------------------------------

/**
 * Open a Wisp pipe backed by a WireGuard tunnel module (`config.module`) or
 * bridge. Never falls back to direct unproxied traffic.
 */
export async function createWireGuardWispPipe(
	config: WireGuardProxyConfig,
	openUdp: (host: string, port: number) => Promise<RawByteStream>,
): Promise<WispPipe> {
	if (config.module) {
		const mod = (await import(/* @vite-ignore */ config.module)) as {
			connect?: (
				cfg: WireGuardProxyConfig,
				udp: (host: string, port: number) => Promise<RawByteStream>,
			) => Promise<WispPipe>;
		};
		if (typeof mod.connect !== 'function') {
			throw new TypeError(
				`WireGuard module ${config.module} does not export connect()`,
			);
		}
		return mod.connect(config, openUdp);
	}
	throw new Error(
		'WireGuard proxy requires a WireGuard tunnel `module` (boringtun + smoltcp WASM) or a `bridge` Wisp URL; refusing to send traffic unproxied',
	);
}
