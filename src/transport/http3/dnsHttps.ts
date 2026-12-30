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
const B64_URL_RE = /[+/]|=+$/g;
const b64UrlChar = (ch: string) => (ch === '+' ? '-' : ch === '/' ? '_' : '');

/** the wire-format query for `name` IN HTTPS, id 0 as RFC 8484 asks */
export function httpsQuery(name: string): Uint8Array {
	const end = name.endsWith('.') ? name.length - 1 : name.length;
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

export function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary).replace(B64_URL_RE, b64UrlChar);
}

/** offset just past the (possibly compressed) name at `offset`, or -1 */
function skipName(view: DataView, offset: number, limit: number): number {
	for (;;) {
		if (offset >= limit) return -1;
		const len = view.getUint8(offset);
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
	const view = new DataView(message);
	const limit = view.byteLength;
	if (limit < 12) return null;
	const rcode = view.getUint8(3) & 0x0f;
	if (rcode !== 0) return null;
	const questions = view.getUint16(4);
	const answers = view.getUint16(6);
	let offset = 12;
	for (let i = 0; i < questions; i++) {
		offset = skipName(view, offset, limit);
		if (offset < 0 || offset + 4 > limit) return null;
		offset += 4;
	}
	for (let i = 0; i < answers; i++) {
		offset = skipName(view, offset, limit);
		if (offset < 0 || offset + 10 > limit) return null;
		const type = view.getUint16(offset);
		const ttl = view.getUint32(offset + 4);
		const length = view.getUint16(offset + 8);
		const start = offset + 10;
		const end = start + length;
		if (end > limit) return null;
		offset = end;
		if (type !== TYPE_HTTPS || start + 2 > end) continue;
		const priority = view.getUint16(start);
		if (priority === 0) continue;
		// the target name is never compressed in RDATA (RFC 9460 2.2)
		let at = skipName(view, start + 2, end);
		if (at < 0) continue;
		const record: HttpsRecord = { h3: false, ttl };
		while (at + 4 <= end) {
			const key = view.getUint16(at);
			const len = view.getUint16(at + 2);
			const value = at + 4;
			const next = value + len;
			if (next > end) break;
			if (key === KEY_ALPN) {
				for (let p = value; p < next;) {
					const n = view.getUint8(p);
					if (p + 1 + n > next) break;
					if (
						n === 2 &&
						view.getUint8(p + 1) === 0x68 &&
						view.getUint8(p + 2) === 0x33
					) {
						record.h3 = true;
						break;
					}
					p += n + 1;
				}
			} else if (key === KEY_PORT && len === 2) {
				record.port = view.getUint16(value);
			}
			at = next;
		}
		return record;
	}
	return null;
}
