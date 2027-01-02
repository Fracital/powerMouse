// CBOR as CTAP2 writes it (the "CTAP2 canonical CBOR encoding form"):
// definite lengths, the shortest form of every integer, and a map's keys
// sorted by their encoded length and then bytewise. Only what an
// authenticator's output needs: integers, booleans, byte strings, text
// strings, arrays and maps.

export type CBORValue =
	| number
	| boolean
	| string
	| Uint8Array
	| CBORValue[]
	| Map<number | string, CBORValue>;

const UTF8_ENCODER = new TextEncoder();

class CborBuf {
	buf = new Uint8Array(512);
	pos = 0;

	ensure(extra: number): void {
		const need = this.pos + extra;
		if (need <= this.buf.length) return;
		let cap = this.buf.length;
		while (cap < need) cap <<= 1;
		const next = new Uint8Array(cap);
		next.set(this.buf.subarray(0, this.pos));
		this.buf = next;
	}

	writeHead(major: number, value: number): void {
		const type = major << 5;
		if (value < 24) {
			this.ensure(1);
			this.buf[this.pos++] = type | value;
		} else if (value < 0x100) {
			this.ensure(2);
			this.buf[this.pos++] = type | 24;
			this.buf[this.pos++] = value;
		} else if (value < 0x10000) {
			this.ensure(3);
			this.buf[this.pos++] = type | 25;
			this.buf[this.pos++] = value >> 8;
			this.buf[this.pos++] = value & 0xff;
		} else if (value < 0x100000000) {
			this.ensure(5);
			this.buf[this.pos++] = type | 26;
			this.buf[this.pos++] = (value >>> 24) & 0xff;
			this.buf[this.pos++] = (value >>> 16) & 0xff;
			this.buf[this.pos++] = (value >>> 8) & 0xff;
			this.buf[this.pos++] = value & 0xff;
		} else {
			this.ensure(9);
			const hi = Math.floor(value / 0x100000000);
			const lo = value >>> 0;
			this.buf[this.pos++] = type | 27;
			this.buf[this.pos++] = (hi >>> 24) & 0xff;
			this.buf[this.pos++] = (hi >>> 16) & 0xff;
			this.buf[this.pos++] = (hi >>> 8) & 0xff;
			this.buf[this.pos++] = hi & 0xff;
			this.buf[this.pos++] = (lo >>> 24) & 0xff;
			this.buf[this.pos++] = (lo >>> 16) & 0xff;
			this.buf[this.pos++] = (lo >>> 8) & 0xff;
			this.buf[this.pos++] = lo & 0xff;
		}
	}

	writeBytes(bytes: Uint8Array): void {
		this.ensure(bytes.length);
		this.buf.set(bytes, this.pos);
		this.pos += bytes.length;
	}
}

function writeValue(w: CborBuf, value: CBORValue): void {
	// the simple values true and false (major type 7)
	if (typeof value === 'boolean') {
		w.ensure(1);
		w.buf[w.pos++] = value ? 0xf5 : 0xf4;
		return;
	}
	if (typeof value === 'number') {
		if (!Number.isSafeInteger(value))
			throw new RangeError('CBOR integer must be a safe integer');
		w.writeHead(value < 0 ? 1 : 0, value < 0 ? -1 - value : value);
		return;
	}
	if (typeof value === 'string') {
		const len = value.length;
		if (len < 128) {
			let ascii = true;
			for (let i = 0; i < len; i++) {
				if (value.charCodeAt(i) >= 128) {
					ascii = false;
					break;
				}
			}
			if (ascii) {
				w.writeHead(3, len);
				w.ensure(len);
				const b = w.buf;
				let p = w.pos;
				for (let i = 0; i < len; i++) b[p++] = value.charCodeAt(i);
				w.pos = p;
				return;
			}
		}
		const bytes = UTF8_ENCODER.encode(value);
		w.writeHead(3, bytes.length);
		w.writeBytes(bytes);
		return;
	}
	if (value instanceof Uint8Array) {
		w.writeHead(2, value.length);
		w.writeBytes(value);
		return;
	}
	if (value instanceof Map) {
		const base = w.pos;
		if (value.size <= 1) {
			w.writeHead(5, value.size);
			if (value.size === 1) {
				const [key, item] = value.entries().next().value!;
				writeValue(w, key);
				writeValue(w, item);
			}
			return;
		}
		const spans: [number, number, number][] = new Array(value.size);
		let idx = 0;
		for (const [key, item] of value) {
			const ks = w.pos;
			writeValue(w, key);
			const ke = w.pos;
			writeValue(w, item);
			spans[idx++] = [ks, ke, w.pos];
		}
		const total = w.pos - base;
		const cmpSpan = (
			a: [number, number, number],
			c: [number, number, number],
			buf: Uint8Array,
			off: number,
		) => {
			const la = a[1] - a[0];
			const lc = c[1] - c[0];
			if (la !== lc) return la - lc;
			const sa = a[0] - off;
			const sc = c[0] - off;
			for (let i = 0; i < la; i++) {
				const d = buf[sa + i] - buf[sc + i];
				if (d !== 0) return d;
			}
			return 0;
		};
		let sorted = true;
		for (let i = 1; i < spans.length; i++) {
			if (cmpSpan(spans[i], spans[i - 1], w.buf, 0) < 0) {
				sorted = false;
				break;
			}
		}
		if (sorted) {
			const n = spans.length;
			const headLen = n < 24 ? 1 : n < 256 ? 2 : n < 65536 ? 3 : 5;
			w.ensure(headLen);
			w.buf.copyWithin(base + headLen, base, base + total);
			w.pos = base;
			w.writeHead(5, n);
			w.pos = base + headLen + total;
			return;
		}
		const tmp = w.buf.slice(base, w.pos);
		w.pos = base;
		spans.sort((a, c) => cmpSpan(a, c, tmp, base));
		w.writeHead(5, spans.length);
		w.ensure(total);
		for (let i = 0; i < spans.length; i++) {
			const s = spans[i];
			const start = s[0] - base;
			const end = s[2] - base;
			w.buf.set(tmp.subarray(start, end), w.pos);
			w.pos += end - start;
		}
		return;
	}
	w.writeHead(4, value.length);
	for (let i = 0; i < value.length; i++) writeValue(w, value[i]);
}

export function concat(parts: ArrayLike<number>[]): Uint8Array {
	let length = 0;
	for (let i = 0; i < parts.length; i++) length += parts[i].length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const SCRATCH = new CborBuf();

export function encodeCBOR(value: CBORValue): Uint8Array {
	SCRATCH.pos = 0;
	try {
		writeValue(SCRATCH, value);
		return SCRATCH.buf.slice(0, SCRATCH.pos);
	} finally {
		SCRATCH.pos = 0;
		// Shrink back if a large attestation grew the shared buffer past 64 KiB.
		if (SCRATCH.buf.length > 65536) SCRATCH.buf = new Uint8Array(512);
	}
}
