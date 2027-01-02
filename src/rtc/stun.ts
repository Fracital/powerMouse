// STUN messages (RFC 8489) as the worker writes and reads them: the Binding
// request behind each srflx candidate, and the TURN client's requests and
// indications (src/rtc/turn.ts). A Binding request is retransmitted on the
// RFC's schedule (RTO 500 ms doubling, seven requests, given up after
// 39.5 s), which is the timing Chrome's 701 "STUN binding request timed
// out" shows.

export const BINDING_REQUEST = 0x0001;
export const BINDING_SUCCESS = 0x0101;
export const BINDING_ERROR = 0x0111;

export const ATTR_MAPPED_ADDRESS = 0x0001;
export const ATTR_USERNAME = 0x0006;
export const ATTR_MESSAGE_INTEGRITY = 0x0008;
export const ATTR_ERROR_CODE = 0x0009;
export const ATTR_CHANNEL_NUMBER = 0x000c;
export const ATTR_LIFETIME = 0x000d;
export const ATTR_XOR_PEER_ADDRESS = 0x0012;
export const ATTR_DATA = 0x0013;
export const ATTR_REALM = 0x0014;
export const ATTR_NONCE = 0x0015;
export const ATTR_XOR_RELAYED_ADDRESS = 0x0016;
export const ATTR_REQUESTED_TRANSPORT = 0x0019;
export const ATTR_XOR_MAPPED_ADDRESS = 0x0020;

/** the send times of the seven requests, ms after the first; the client gives up 8 s after the last */
export const STUN_SCHEDULE_MS = [0, 500, 1500, 3500, 7500, 15500, 31500];
export const STUN_GIVE_UP_MS = 39500;

export interface Address {
	address: string;
	port: number;
}

export const joinAddress = (host: string, port: number | string) =>
	host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
export function splitAddress(address: string): { host: string; port: number } {
	const at = address.lastIndexOf(':');
	let host = address.slice(0, at);
	if (host.startsWith('[')) host = host.slice(1, -1);
	return { host, port: Number(address.slice(at + 1)) };
}

export type Attribute = [type: number, value: Uint8Array];

const TX_ID_BYTES = 12;
const TX_ID_POOL_COUNT = 64;
const TX_ID_POOL_BYTES = TX_ID_BYTES * TX_ID_POOL_COUNT;
const txIdPool = new Uint8Array(TX_ID_POOL_BYTES);
let txIdOffset = TX_ID_POOL_BYTES;

export function transactionId(): Uint8Array {
	if (txIdOffset >= TX_ID_POOL_BYTES) {
		crypto.getRandomValues(txIdPool);
		txIdOffset = 0;
	}
	const end = txIdOffset + TX_ID_BYTES;
	const id = txIdPool.slice(txIdOffset, end);
	txIdPool.fill(0, txIdOffset, end);
	txIdOffset = end;
	return id;
}

/** a STUN message: the header, then each attribute padded to four bytes */
export function stunMessage(
	type: number,
	id: Uint8Array,
	attributes: Attribute[] = [],
): Uint8Array {
	let size = 0;
	const attrLen = attributes.length;
	for (let i = 0; i < attrLen; i++) {
		size += 4 + ((attributes[i][1].length + 3) & ~3);
	}
	const bytes = new Uint8Array(20 + size);
	bytes[0] = (type >>> 8) & 0xff;
	bytes[1] = type & 0xff;
	bytes[2] = (size >>> 8) & 0xff;
	bytes[3] = size & 0xff;
	bytes[4] = 0x21;
	bytes[5] = 0x12;
	bytes[6] = 0xa4;
	bytes[7] = 0x42;
	for (let i = 0; i < 12; i++) bytes[8 + i] = id[i];
	let at = 20;
	for (let i = 0; i < attrLen; i++) {
		const attr = attributes[i];
		const attribute = attr[0];
		const value = attr[1];
		const len = value.length;
		bytes[at] = (attribute >>> 8) & 0xff;
		bytes[at + 1] = attribute & 0xff;
		bytes[at + 2] = (len >>> 8) & 0xff;
		bytes[at + 3] = len & 0xff;
		bytes.set(value, at + 4);
		at += 4 + ((len + 3) & ~3);
	}
	return bytes;
}

export function bindingRequest(): { bytes: Uint8Array; id: Uint8Array } {
	const id = transactionId();
	return { bytes: stunMessage(BINDING_REQUEST, id), id };
}

/** whether `bytes` is a STUN response (success or error) with this transaction id */
export function isAnswerTo(bytes: Uint8Array, id: Uint8Array): boolean {
	if (bytes.length < 20 || (bytes[0] & 0xc0) !== 0) return false;
	if ((bytes[0] & 0x01) === 0) return false;
	if (
		bytes[4] !== 0x21 ||
		bytes[5] !== 0x12 ||
		bytes[6] !== 0xa4 ||
		bytes[7] !== 0x42
	)
		return false;
	for (let at = 0; at < 12; at++) if (bytes[8 + at] !== id[at]) return false;
	return true;
}

export interface StunMessage {
	type: number;
	id: Uint8Array;
	attributes: Attribute[];
	/** where each attribute starts in the message, for the integrity check's prefix */
	offsets: number[];
}

/** a STUN message's parts, `null` for bytes that are not one */
export function parseStun(bytes: Uint8Array): StunMessage | null {
	if (bytes.length < 20 || bytes[0] & 0xc0) return null;
	if (
		bytes[4] !== 0x21 ||
		bytes[5] !== 0x12 ||
		bytes[6] !== 0xa4 ||
		bytes[7] !== 0x42
	)
		return null;
	const end = Math.min(bytes.length, 20 + ((bytes[2] << 8) | bytes[3]));
	const attributes: Attribute[] = [];
	const offsets: number[] = [];
	let at = 20;
	while (at + 4 <= end) {
		const size = (bytes[at + 2] << 8) | bytes[at + 3];
		if (at + 4 + size > end) break;
		attributes.push([
			(bytes[at] << 8) | bytes[at + 1],
			bytes.subarray(at + 4, at + 4 + size),
		]);
		offsets.push(at);
		at += 4 + ((size + 3) & ~3);
	}
	return {
		type: (bytes[0] << 8) | bytes[1],
		id: bytes.slice(8, 20),
		attributes,
		offsets,
	};
}

export function attributeOf(
	message: StunMessage,
	type: number,
): Uint8Array | null {
	const attrs = message.attributes;
	for (let i = 0; i < attrs.length; i++) {
		const entry = attrs[i];
		if (entry[0] === type) return entry[1];
	}
	return null;
}

/** the code of an ERROR-CODE attribute (401, 438, ...), `null` without one */
export function errorOf(message: StunMessage): number | null {
	const value = attributeOf(message, ATTR_ERROR_CODE);
	if (!value || value.length < 4) return null;
	return (value[2] & 0x07) * 100 + value[3];
}

/** the mask an XOR address is folded with: the magic cookie, then the transaction id */
function mask(id: Uint8Array): Uint8Array {
	const out = new Uint8Array(16);
	out[0] = 0x21;
	out[1] = 0x12;
	out[2] = 0xa4;
	out[3] = 0x42;
	out.set(id, 4);
	return out;
}

/** an address attribute's value, XORed (XOR-MAPPED, XOR-PEER, XOR-RELAYED) or plain (MAPPED) */
export function decodeAddress(
	value: Uint8Array,
	id: Uint8Array,
	xor = true,
): Address | null {
	if (value.length < 8) return null;
	const m0 = xor ? 0x21 : 0;
	const m1 = xor ? 0x12 : 0;
	const port = ((value[2] ^ m0) << 8) | (value[3] ^ m1);
	if (value[1] === 0x01) {
		const m2 = xor ? 0xa4 : 0;
		const m3 = xor ? 0x42 : 0;
		return {
			address: `${value[4] ^ m0}.${value[5] ^ m1}.${value[6] ^ m2}.${value[7] ^ m3}`,
			port,
		};
	}
	if (value[1] === 0x02 && value.length >= 20) {
		const m2 = xor ? 0xa4 : 0;
		const m3 = xor ? 0x42 : 0;
		const w0 = hexWord(value[4] ^ m0, value[5] ^ m1);
		const w1 = hexWord(value[6] ^ m2, value[7] ^ m3);
		const w2 = hexWord(
			value[8] ^ (xor ? id[0] : 0),
			value[9] ^ (xor ? id[1] : 0),
		);
		const w3 = hexWord(
			value[10] ^ (xor ? id[2] : 0),
			value[11] ^ (xor ? id[3] : 0),
		);
		const w4 = hexWord(
			value[12] ^ (xor ? id[4] : 0),
			value[13] ^ (xor ? id[5] : 0),
		);
		const w5 = hexWord(
			value[14] ^ (xor ? id[6] : 0),
			value[15] ^ (xor ? id[7] : 0),
		);
		const w6 = hexWord(
			value[16] ^ (xor ? id[8] : 0),
			value[17] ^ (xor ? id[9] : 0),
		);
		const w7 = hexWord(
			value[18] ^ (xor ? id[10] : 0),
			value[19] ^ (xor ? id[11] : 0),
		);
		return {
			address: `${w0}:${w1}:${w2}:${w3}:${w4}:${w5}:${w6}:${w7}`,
			port,
		};
	}
	return null;
}

const HEX_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_BYTE[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const HEX_BYTE_NO_PAD: string[] = new Array(256);
for (let i = 0; i < 16; i++) HEX_BYTE_NO_PAD[i] = '0123456789abcdef'[i]!;
for (let i = 16; i < 256; i++)
	HEX_BYTE_NO_PAD[i] =
		'0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const hexWord = (hi: number, lo: number): string =>
	hi === 0 ? HEX_BYTE_NO_PAD[lo] : HEX_BYTE_NO_PAD[hi] + HEX_BYTE[lo];

/** the bytes of an IPv6 address in text (with `::`), `null` for anything else */
function ipv6Bytes(text: string): Uint8Array | null {
	const len = text.length;
	if (len < 2) return null;
	const out = new Uint8Array(16);
	let count = 0;
	let compressAt = -1;
	let i = 0;
	if (text.charCodeAt(0) === 58) {
		if (text.charCodeAt(1) !== 58) return null;
		compressAt = 0;
		i = 2;
		if (i === len) return out;
	}
	while (i < len) {
		let digits = 0;
		let word = 0;
		while (i < len) {
			const c = text.charCodeAt(i);
			let hex: number;
			if (c >= 48 && c <= 57) hex = c - 48;
			else if (c >= 97 && c <= 102) hex = c - 87;
			else if (c >= 65 && c <= 70) hex = c - 55;
			else break;
			if (++digits > 4) return null;
			word = (word << 4) | hex;
			i++;
		}
		if (digits === 0 || count >= 8) return null;
		out[count * 2] = word >> 8;
		out[count * 2 + 1] = word & 0xff;
		count++;
		if (i === len) break;
		if (text.charCodeAt(i) !== 58) return null;
		i++;
		if (i === len) return null;
		if (text.charCodeAt(i) === 58) {
			if (compressAt !== -1) return null;
			compressAt = count;
			i++;
		}
	}
	if (compressAt === -1) {
		return count === 8 ? out : null;
	}
	const missing = 8 - count;
	if (missing < 1) return null;
	if (count > compressAt) {
		out.copyWithin((compressAt + missing) * 2, compressAt * 2, count * 2);
	}
	out.fill(0, compressAt * 2, (compressAt + missing) * 2);
	return out;
}

/** an XOR address attribute's value for `host:port`, `null` when the host is a name */
export function encodeAddress(
	host: string,
	port: number,
	id: Uint8Array,
): Uint8Array | null {
	const fold = mask(id);
	let raw: Uint8Array;
	if (host.includes(':')) {
		const bytes = ipv6Bytes(host);
		if (!bytes) return null;
		raw = bytes;
	} else {
		const len = host.length;
		raw = new Uint8Array(4);
		let pos = 0;
		for (let k = 0; k < 4; k++) {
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
			raw[k] = val;
			if (k < 3) {
				if (pos >= len || host.charCodeAt(pos) !== 46) return null;
				pos++;
			}
		}
		if (pos !== len) return null;
	}
	const out = new Uint8Array(4 + raw.length);
	out[1] = raw.length === 4 ? 0x01 : 0x02;
	out[2] = (port >> 8) ^ fold[0];
	out[3] = (port & 0xff) ^ fold[1];
	for (let k = 0; k < raw.length; k++) out[4 + k] = raw[k] ^ fold[k];
	return out;
}

/**
 * The reflexive address a Binding answer carries, `{ error }` for an error
 * answer, `null` for one without an address
 */
export function reflexiveOf(
	bytes: Uint8Array,
): Address | { error: number } | null {
	const message = parseStun(bytes);
	if (
		!message ||
		(message.type !== BINDING_SUCCESS && message.type !== BINDING_ERROR)
	)
		return null;
	const error = errorOf(message);
	if (error !== null) return { error };
	const xored = attributeOf(message, ATTR_XOR_MAPPED_ADDRESS);
	if (xored) return decodeAddress(xored, message.id);
	const plain = attributeOf(message, ATTR_MAPPED_ADDRESS);
	return plain ? decodeAddress(plain, message.id, false) : null;
}
