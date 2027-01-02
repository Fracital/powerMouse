// The DTLS certificate of a connection: an ECDSA P-256 key from WebCrypto
// and a self-signed X.509 certificate written here (DER by hand: the stack's
// crypto backend verifies and signs but generates none), as Chrome's own
// (subject and issuer `CN=WebRTC`, valid from a day ago for thirty days,
// ecdsa-with-SHA256). The stack takes the certificate DER and the PKCS#8
// key DER; the fingerprint in the SDP is the stack's SHA-256 of the DER.

export interface Certificate {
	/** the certificate, DER */
	certificate: Uint8Array;
	/** the private key, PKCS#8 DER */
	privateKey: Uint8Array;
	/** `sha-256 AA:BB:...` as it reads in `a=fingerprint` */
	fingerprint: string;
	expires: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const utf8Encoder = new TextEncoder();

// --- DER ---

function length(len: number): number[] {
	if (len < 0x80) return [len];
	if (len < 0x100) return [0x81, len];
	if (len < 0x10000) return [0x82, len >> 8, len & 0xff];
	if (len < 0x1000000) return [0x83, len >> 16, (len >> 8) & 0xff, len & 0xff];
	return [
		0x84,
		(len >>> 24) & 0xff,
		(len >> 16) & 0xff,
		(len >> 8) & 0xff,
		len & 0xff,
	];
}
function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
	let total = 0;
	for (const part of parts) total += part.length;
	const head = [tag, ...length(total)];
	const out = new Uint8Array(head.length + total);
	out.set(head);
	let at = head.length;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}
const seq = (...parts: Uint8Array[]) => tlv(0x30, ...parts);
const set = (...parts: Uint8Array[]) => tlv(0x31, ...parts);
/**
 * A non-negative INTEGER from its big-endian bytes, as DER has it: in the
 * fewest bytes, with a zero byte first only where the first would read as
 * a sign. A parser of the far end refuses any other (dimpl's, OpenSSL's),
 * and with it the certificate and the handshake.
 */
function withLeadingZero(bytes: Uint8Array): Uint8Array {
	const out = new Uint8Array(bytes.length + 1);
	out.set(bytes, 1);
	return out;
}
function integer(bytes: Uint8Array): Uint8Array {
	let at = 0;
	while (at < bytes.length - 1 && bytes[at] === 0 && !(bytes[at + 1] & 0x80))
		at++;
	const value = bytes.subarray(at);
	return tlv(0x02, value[0] & 0x80 ? withLeadingZero(value) : value);
}
const bitString = (bytes: Uint8Array) => tlv(0x03, withLeadingZero(bytes));
function encodeAsciiOrUtf8(text: string): Uint8Array {
	const len = text.length;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return utf8Encoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return utf8Encoder.encode(text);
}

const utf8 = (text: string) => tlv(0x0c, encodeAsciiOrUtf8(text));
const explicit = (n: number, inner: Uint8Array) => tlv(0xa0 | n, inner);
const VERSION_V3 = explicit(0, integer(new Uint8Array([2])));
const nul = new Uint8Array([0x05, 0x00]);
function oid(dotted: string): Uint8Array {
	const len = dotted.length;
	let i = 0;
	let p0 = 0;
	while (i < len) {
		const c = dotted.charCodeAt(i++);
		if (c === 46) break;
		p0 = p0 * 10 + (c - 48);
	}
	let p1 = 0;
	while (i < len) {
		const c = dotted.charCodeAt(i++);
		if (c === 46) break;
		p1 = p1 * 10 + (c - 48);
	}
	const bytes: number[] = [p0 * 40 + p1];
	while (i < len) {
		let part = 0;
		while (i < len) {
			const c = dotted.charCodeAt(i++);
			if (c === 46) break;
			part = part * 10 + (c - 48);
		}
		if (part < 128) {
			bytes.push(part);
		} else if (part < 16384) {
			bytes.push(0x80 | (part >> 7), part & 0x7f);
		} else if (part < 2097152) {
			bytes.push(0x80 | (part >> 14), 0x80 | ((part >> 7) & 0x7f), part & 0x7f);
		} else if (part < 268435456) {
			bytes.push(
				0x80 | (part >> 21),
				0x80 | ((part >> 14) & 0x7f),
				0x80 | ((part >> 7) & 0x7f),
				part & 0x7f,
			);
		} else {
			const chunk: number[] = [part & 0x7f];
			for (let n = part >> 7; n > 0; n >>= 7) chunk.unshift(0x80 | (n & 0x7f));
			for (let j = 0; j < chunk.length; j++) bytes.push(chunk[j]);
		}
	}
	return tlv(0x06, new Uint8Array(bytes));
}
function utcTime(at: number): Uint8Array {
	const d = new Date(at);
	const out = new Uint8Array(13);
	const y = d.getUTCFullYear() % 100;
	const m = d.getUTCMonth() + 1;
	const day = d.getUTCDate();
	const h = d.getUTCHours();
	const min = d.getUTCMinutes();
	const s = d.getUTCSeconds();
	out[0] = 48 + Math.floor(y / 10);
	out[1] = 48 + (y % 10);
	out[2] = 48 + Math.floor(m / 10);
	out[3] = 48 + (m % 10);
	out[4] = 48 + Math.floor(day / 10);
	out[5] = 48 + (day % 10);
	out[6] = 48 + Math.floor(h / 10);
	out[7] = 48 + (h % 10);
	out[8] = 48 + Math.floor(min / 10);
	out[9] = 48 + (min % 10);
	out[10] = 48 + Math.floor(s / 10);
	out[11] = 48 + (s % 10);
	out[12] = 90;
	return tlv(0x17, out);
}

const ECDSA_WITH_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const COMMON_NAME = oid('2.5.4.3');

/** an ECDSA signature from WebCrypto's raw r||s to DER */
function derSignature(raw: Uint8Array): Uint8Array {
	const half = raw.length / 2;
	return seq(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
}

const HEX_LOWER_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LOWER_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const HEX_UPPER_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_UPPER_BYTE[i] =
		'0123456789ABCDEF'[i >>> 4]! + '0123456789ABCDEF'[i & 15]!;

const hex = (bytes: Uint8Array) => {
	let out = '';
	for (let i = 0; i < bytes.length; i++) out += HEX_LOWER_LUT[bytes[i]!];
	return out;
};

export async function generateCertificate(): Promise<Certificate> {
	const keys = await crypto.subtle.generateKey(
		{ name: 'ECDSA', namedCurve: 'P-256' },
		true,
		['sign', 'verify'],
	);
	const spki = new Uint8Array(
		await crypto.subtle.exportKey('spki', keys.publicKey),
	);
	const privateKey = new Uint8Array(
		await crypto.subtle.exportKey('pkcs8', keys.privateKey),
	);
	// 64 random bits, as Chrome's: eight bytes, or nine with the sign byte
	const serial = crypto.getRandomValues(new Uint8Array(8));
	const name = seq(set(seq(COMMON_NAME, utf8('WebRTC'))));
	const now = Date.now();
	const notBefore = now - DAY_MS;
	const expires = now + 30 * DAY_MS;
	const tbs = seq(
		VERSION_V3,
		integer(serial),
		ECDSA_WITH_SHA256,
		name,
		seq(utcTime(notBefore), utcTime(expires)),
		name,
		spki,
	);
	const signature = new Uint8Array(
		await crypto.subtle.sign(
			{ name: 'ECDSA', hash: 'SHA-256' },
			keys.privateKey,
			tbs as BufferSource,
		),
	);
	const certificate = seq(
		tbs,
		ECDSA_WITH_SHA256,
		bitString(derSignature(signature)),
	);
	const digest = new Uint8Array(
		await crypto.subtle.digest('SHA-256', certificate as BufferSource),
	);
	let fp =
		digest.length > 0 ? `sha-256 ${HEX_UPPER_BYTE[digest[0]!]}` : 'sha-256 ';
	for (let i = 1; i < digest.length; i++)
		fp += `:${HEX_UPPER_BYTE[digest[i]!]}`;
	const fingerprint = fp;
	return { certificate, privateKey, fingerprint, expires };
}

export { hex, nul };
