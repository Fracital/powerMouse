// HTTPS resource records (RFC 9460) over DNS-over-HTTPS (RFC 8484): Chrome
// reads one alongside the A/AAAA lookup and connects with QUIC at once when
// its `alpn` names h3, before any Alt-Svc. A proxied page has no resolver of
// its own, so the query goes to a DoH server through the base transport.

/** what an HTTPS record says about HTTP/3 for the name */
export interface HttpsRecord {
	h3: boolean;
	/** the record's `port`, when it names one */
	port?: number;
	/** seconds the answer may be kept */
	ttl: number;
}

const TYPE_HTTPS = 65;
const KEY_ALPN = 1;
const KEY_PORT = 3;
const encoder = new TextEncoder();

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function httpsQueryUtf8(name: string, end: number): Uint8Array {
	const out: number[] = [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
	let pos = 0;
	for (;;) {
		const dot = name.indexOf('.', pos);
		const segEnd = dot === -1 || dot > end ? end : dot;
		const len = segEnd - pos;
		if (!len) throw new Error('bad DNS name');
		let ascii = true;
		for (let i = pos; i < segEnd; i++) {
			if (name.charCodeAt(i) > 127) {
				ascii = false;
				break;
			}
		}
		if (ascii) {
			if (len > 63) throw new Error('bad DNS name');
			out.push(len);
			for (let i = pos; i < segEnd; i++) out.push(name.charCodeAt(i));
		} else {
			const bytes = encoder.encode(name.slice(pos, segEnd));
			if (!bytes.length || bytes.length > 63) throw new Error('bad DNS name');
			out.push(bytes.length);
			for (let j = 0; j < bytes.length; j++) out.push(bytes[j]);
		}
		if (segEnd === end) break;
		pos = segEnd + 1;
	}
	out.push(0, 0, TYPE_HTTPS, 0, 1);
	return new Uint8Array(out);
}

/** the wire-format query for `name` IN HTTPS, id 0 as RFC 8484 asks */
export function httpsQuery(name: string): Uint8Array {
	const end =
		name.length > 0 && name.charCodeAt(name.length - 1) === 46
			? name.length - 1
			: name.length;
	const buf = new Uint8Array(end + 18);
	buf[2] = 1;
	buf[5] = 1;
	let pos = 0;
	let w = 12;
	for (;;) {
		const dot = name.indexOf('.', pos);
		const segEnd = dot === -1 || dot > end ? end : dot;
		const len = segEnd - pos;
		if (len === 0) throw new Error('bad DNS name');
		if (len > 63) return httpsQueryUtf8(name, end);
		buf[w++] = len;
		for (let i = pos; i < segEnd; i++) {
			const c = name.charCodeAt(i);
			if (c > 127) return httpsQueryUtf8(name, end);
			buf[w++] = c;
		}
		if (segEnd === end) break;
		pos = segEnd + 1;
	}
	buf[w + 2] = TYPE_HTTPS;
	buf[w + 4] = 1;
	return buf;
}

export function base64url(bytes: Uint8Array): string {
	const len = bytes.length;
	let out = '';
	let i = 0;
	const full = len - (len % 3);
	for (; i < full; i += 3) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
		out +=
			B64U[(n >> 18) & 63] +
			B64U[(n >> 12) & 63] +
			B64U[(n >> 6) & 63] +
			B64U[n & 63];
	}
	const rem = len - full;
	if (rem === 1) {
		const n = bytes[i];
		out += B64U[n >> 2] + B64U[(n & 3) << 4];
	} else if (rem === 2) {
		const n = (bytes[i] << 8) | bytes[i + 1];
		out += B64U[n >> 10] + B64U[(n >> 4) & 63] + B64U[(n & 15) << 2];
	}
	return out;
}

/** offset just past the (possibly compressed) name at `offset`, or -1 */
function skipName(bytes: Uint8Array, offset: number, limit: number): number {
	for (;;) {
		if (offset >= limit) return -1;
		const len = bytes[offset];
		if (len === 0) return offset + 1;
		const hi = len & 0xc0;
		if (hi === 0xc0) return offset + 2 <= limit ? offset + 2 : -1;
		if (hi !== 0) return -1;
		offset += len + 1;
	}
}

/**
 * The first ServiceMode HTTPS record in a DoH answer, or `null` when there
 * is none (an AliasMode record, or no record at all, names nothing here).
 * A record for the CNAME target the resolver followed counts as the name's.
 */
export function parseHttpsAnswer(message: ArrayBuffer): HttpsRecord | null {
	const bytes = new Uint8Array(message);
	const limit = bytes.byteLength;
	if (limit < 12) return null;
	const rcode = bytes[3] & 0x0f;
	if (rcode !== 0) return null;
	const questions = (bytes[4] << 8) | bytes[5];
	const answers = (bytes[6] << 8) | bytes[7];
	let offset = 12;
	for (let i = 0; i < questions; i++) {
		offset = skipName(bytes, offset, limit);
		if (offset < 0 || offset + 4 > limit) return null;
		offset += 4;
	}
	for (let i = 0; i < answers; i++) {
		offset = skipName(bytes, offset, limit);
		if (offset < 0 || offset + 10 > limit) return null;
		const type = (bytes[offset] << 8) | bytes[offset + 1];
		const ttl =
			((bytes[offset + 4] << 24) |
				(bytes[offset + 5] << 16) |
				(bytes[offset + 6] << 8) |
				bytes[offset + 7]) >>>
			0;
		const length = (bytes[offset + 8] << 8) | bytes[offset + 9];
		const start = offset + 10;
		const end = start + length;
		if (end > limit) return null;
		offset = end;
		if (type !== TYPE_HTTPS || start + 2 > end) continue;
		const priority = (bytes[start] << 8) | bytes[start + 1];
		if (priority === 0) continue;
		// the target name is never compressed in RDATA (RFC 9460 2.2)
		let at = skipName(bytes, start + 2, end);
		if (at < 0) continue;
		const record: HttpsRecord = { h3: false, ttl };
		while (at + 4 <= end) {
			const key = (bytes[at] << 8) | bytes[at + 1];
			const len = (bytes[at + 2] << 8) | bytes[at + 3];
			const value = at + 4;
			const next = value + len;
			if (next > end) break;
			if (key === KEY_ALPN) {
				for (let p = value; p < next;) {
					const n = bytes[p];
					if (n === 0) break;
					if (p + 1 + n > next) break;
					if (n === 2 && bytes[p + 1] === 0x68 && bytes[p + 2] === 0x33) {
						record.h3 = true;
						break;
					}
					p += n + 1;
				}
			} else if (key === KEY_PORT && len === 2) {
				const port = (bytes[value] << 8) | bytes[value + 1];
				if (port >= 1 && port <= 65535) record.port = port;
			}
			at = next;
		}
		return record;
	}
	return null;
}
