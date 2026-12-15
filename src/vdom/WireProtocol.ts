// Lightweight binary + LZ4-block-compressed wire protocol for worker-to-host
// and worker-to-worker MessagePort / postMessage communication.
//
// Avoids JSON serialization completely: values are encoded into a compact
// tag-length-value binary buffer with varint lengths, a per-frame string
// intern table, raw Uint8Array embedding (zero base64), and optional fast
// synchronous LZ4-style block compression. The resulting ArrayBuffer is
// transferred zero-copy via postMessage(buf, [buf]).

export const WIRE_MAGIC_0 = 0x53; // 'S'
export const WIRE_MAGIC_1 = 0x57; // 'W'
export const WIRE_VERSION = 1;
export const WIRE_HEADER_BYTES = 12;

export const WIRE_FLAG_COMPRESSED = 1 << 0;
export const WIRE_FLAG_HAS_PORTS = 1 << 1;

export const WIRE_OP = {
	INIT: 0x01,
	READY: 0x02,
	LOAD_HTML: 0x03,
	EVAL: 0x04,
	EVAL_RESULT: 0x05,
	MUTATIONS: 0x06,
	EVENT: 0x07,
	CHILD_FRAME_CREATE: 0x08,
	CHILD_FRAME_NAVIGATE: 0x09,
	CHILD_FRAME_REMOVE: 0x0a,
	PORT_CONNECT: 0x0b,
	PORT_DISCONNECT: 0x0c,
	POST_MESSAGE: 0x0d,
	BROADCAST: 0x0e,
	PING: 0x0f,
	PONG: 0x10,
	DISPOSE: 0x11,
	ERROR: 0x12,
	NAVIGATE: 0x13,
	LAYOUT_SYNC: 0x14,
	CUSTOM: 0x7f,
} as const;

export type WireOpcode = (typeof WIRE_OP)[keyof typeof WIRE_OP];

const TAG = {
	UNDEFINED: 0x00,
	NULL: 0x01,
	FALSE: 0x02,
	TRUE: 0x03,
	INT32: 0x04,
	FLOAT64: 0x05,
	STRING: 0x06,
	STRING_REF: 0x07,
	BYTES: 0x08,
	ARRAY: 0x09,
	OBJECT: 0x0a,
	BIGINT: 0x0b,
	DATE: 0x0c,
	ERROR: 0x0d,
	MAP: 0x0e,
	SET: 0x0f,
	REGEXP: 0x10,
} as const;

export interface WireEncodeOptions {
	/** Sequence number (0-65535) for request/response correlation. */
	seq?: number;
	/** Whether to compress payloads above compressThreshold (default true). */
	compress?: boolean;
	/** Minimum uncompressed payload size in bytes to attempt compression (default 128). */
	compressThreshold?: number;
	/** Set WIRE_FLAG_HAS_PORTS in header. */
	hasPorts?: boolean;
}

export interface WireFrame<T = unknown> {
	opcode: WireOpcode;
	seq: number;
	flags: number;
	compressed: boolean;
	payload: T;
	wireBytes: number;
	rawBytes: number;
}

export interface WireMessageTarget {
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Reusable LZ hash table (4096 entries = 16 KiB) to avoid per-call allocations.
const LZ_HASH_BITS = 12;
const LZ_HASH_SIZE = 1 << LZ_HASH_BITS;
const LZ_HASH_MASK = LZ_HASH_SIZE - 1;
const LZ_MIN_MATCH = 4;
const LZ_MAX_DISTANCE = 0xffff;
const sharedHashTable = new Int32Array(LZ_HASH_SIZE);

// ---------------------------------------------------------------------------
// Fast synchronous LZ4-style block compression / decompression
// ---------------------------------------------------------------------------

/**
 * Compresses `src` using a fast LZ4-compatible block format:
 *   token = (litLenNib << 4) | matchLenNib
 *   [extra literal len bytes if litLenNib === 15]
 *   [literal bytes]
 *   [2-byte LE offset]
 *   [extra match len bytes if matchLenNib === 15]
 *
 * Returns a new Uint8Array if compressed output is strictly smaller than `src`,
 * or null when the input is incompressible.
 */
export function lzCompress(src: Uint8Array): Uint8Array | null {
	const srcLen = src.length;
	if (srcLen < 16) return null;

	// Only accept outputs strictly smaller than srcLen.
	const maxOut = srcLen - 1;
	const out = new Uint8Array(srcLen + 16);
	let op = 0;

	sharedHashTable.fill(-1);

	let ip = 0;
	let anchor = 0;
	const mflimit = srcLen - 12;
	const matchLimit = srcLen - 5;

	while (ip <= mflimit) {
		const v =
			src[ip] | (src[ip + 1] << 8) | (src[ip + 2] << 16) | (src[ip + 3] << 24);
		const h = (Math.imul(v, 2654435761) >>> (32 - LZ_HASH_BITS)) & LZ_HASH_MASK;
		const ref = sharedHashTable[h];
		sharedHashTable[h] = ip;

		if (
			ref < 0 ||
			ip - ref > LZ_MAX_DISTANCE ||
			src[ref] !== src[ip] ||
			src[ref + 1] !== src[ip + 1] ||
			src[ref + 2] !== src[ip + 2] ||
			src[ref + 3] !== src[ip + 3]
		) {
			ip++;
			continue;
		}

		// Extend match forward.
		let matchLen = LZ_MIN_MATCH;
		while (
			ip + matchLen < matchLimit &&
			src[ref + matchLen] === src[ip + matchLen]
		) {
			matchLen++;
		}

		const litLen = ip - anchor;
		const mlCode = matchLen - LZ_MIN_MATCH;

		// Bail early if output would not beat raw size.
		if (op + 1 + litLen + 2 + ((litLen + mlCode) >> 8) >= maxOut) {
			return null;
		}

		const tokenPos = op++;
		const litNib = litLen >= 15 ? 15 : litLen;
		const mlNib = mlCode >= 15 ? 15 : mlCode;
		out[tokenPos] = (litNib << 4) | mlNib;

		if (litLen >= 15) {
			let rem = litLen - 15;
			while (rem >= 255) {
				out[op++] = 255;
				rem -= 255;
			}
			out[op++] = rem;
		}

		if (litLen > 0) {
			out.set(src.subarray(anchor, anchor + litLen), op);
			op += litLen;
		}

		const offset = ip - ref;
		out[op++] = offset & 0xff;
		out[op++] = (offset >>> 8) & 0xff;

		if (mlCode >= 15) {
			let rem = mlCode - 15;
			while (rem >= 255) {
				out[op++] = 255;
				rem -= 255;
			}
			out[op++] = rem;
		}

		ip += matchLen;
		anchor = ip;
	}

	// Emit trailing literals.
	const lastLit = srcLen - anchor;
	if (op + 1 + lastLit + (lastLit >> 8) >= maxOut) {
		return null;
	}

	const litNib = lastLit >= 15 ? 15 : lastLit;
	out[op++] = litNib << 4;
	if (lastLit >= 15) {
		let rem = lastLit - 15;
		while (rem >= 255) {
			out[op++] = 255;
			rem -= 255;
		}
		out[op++] = rem;
	}
	if (lastLit > 0) {
		out.set(src.subarray(anchor, srcLen), op);
		op += lastLit;
	}

	if (op >= srcLen) return null;
	return out.subarray(0, op);
}

/**
 * Decompresses an LZ4-style block produced by `lzCompress` into a Uint8Array
 * of exact length `uncompressedLen`.
 */
export function lzDecompress(
	src: Uint8Array,
	uncompressedLen: number,
): Uint8Array {
	const out = new Uint8Array(uncompressedLen);
	const srcLen = src.length;
	let ip = 0;
	let op = 0;

	while (ip < srcLen) {
		const token = src[ip++];
		let litLen = token >>> 4;
		if (litLen === 15) {
			let b = 255;
			while (b === 255 && ip < srcLen) {
				b = src[ip++];
				litLen += b;
			}
		}

		if (litLen > 0) {
			if (ip + litLen > srcLen || op + litLen > uncompressedLen) {
				throw new RangeError('WireProtocol: corrupt compressed literal length');
			}
			out.set(src.subarray(ip, ip + litLen), op);
			ip += litLen;
			op += litLen;
		}

		if (ip >= srcLen) break;

		if (ip + 2 > srcLen) {
			throw new RangeError('WireProtocol: truncated match offset');
		}
		const offset = src[ip] | (src[ip + 1] << 8);
		ip += 2;
		if (offset === 0 || offset > op) {
			throw new RangeError('WireProtocol: invalid match offset');
		}

		let matchLen = (token & 0x0f) + LZ_MIN_MATCH;
		if ((token & 0x0f) === 15) {
			let b = 255;
			while (b === 255 && ip < srcLen) {
				b = src[ip++];
				matchLen += b;
			}
		}

		if (op + matchLen > uncompressedLen) {
			throw new RangeError('WireProtocol: match overflows output buffer');
		}

		// Byte-by-byte copy handles overlapping RLE-style matches (offset < matchLen).
		let matchPos = op - offset;
		for (let i = 0; i < matchLen; i++) {
			out[op++] = out[matchPos++];
		}
	}

	if (op !== uncompressedLen) {
		throw new RangeError(
			`WireProtocol: decompressed size mismatch (${op} !== ${uncompressedLen})`,
		);
	}
	return out;
}

// ---------------------------------------------------------------------------
// Growable binary writer & reader with per-frame string interning
// ---------------------------------------------------------------------------

class BinaryWriter {
	buf: Uint8Array;
	view: DataView;
	pos = 0;
	private strings = new Map<string, number>();

	constructor(initialCapacity = 256) {
		this.buf = new Uint8Array(initialCapacity);
		this.view = new DataView(this.buf.buffer);
	}

	private ensure(extra: number): void {
		const need = this.pos + extra;
		if (need <= this.buf.length) return;
		let next = this.buf.length * 2;
		while (next < need) next *= 2;
		const grown = new Uint8Array(next);
		grown.set(this.buf.subarray(0, this.pos), 0);
		this.buf = grown;
		this.view = new DataView(this.buf.buffer);
	}

	writeU8(v: number): void {
		this.ensure(1);
		this.buf[this.pos++] = v & 0xff;
	}

	writeVarUint(v: number): void {
		let n = v >>> 0;
		this.ensure(5);
		while (n >= 0x80) {
			this.buf[this.pos++] = (n & 0x7f) | 0x80;
			n >>>= 7;
		}
		this.buf[this.pos++] = n;
	}

	writeZigZag(v: number): void {
		const zz = ((v << 1) ^ (v >> 31)) >>> 0;
		this.writeVarUint(zz);
	}

	writeF64(v: number): void {
		this.ensure(8);
		this.view.setFloat64(this.pos, v, true);
		this.pos += 8;
	}

	writeBytesRaw(bytes: Uint8Array): void {
		this.ensure(bytes.length);
		this.buf.set(bytes, this.pos);
		this.pos += bytes.length;
	}

	writeStringInterned(s: string): void {
		const existing = this.strings.get(s);
		if (existing !== undefined) {
			this.writeU8(TAG.STRING_REF);
			this.writeVarUint(existing);
			return;
		}
		const id = this.strings.size;
		this.strings.set(s, id);
		const encoded = textEncoder.encode(s);
		this.writeU8(TAG.STRING);
		this.writeVarUint(encoded.length);
		this.writeBytesRaw(encoded);
	}

	writeValue(val: unknown, depth = 0): void {
		if (depth > 64) {
			this.writeU8(TAG.UNDEFINED);
			return;
		}
		if (val === undefined) {
			this.writeU8(TAG.UNDEFINED);
			return;
		}
		if (val === null) {
			this.writeU8(TAG.NULL);
			return;
		}
		switch (typeof val) {
			case 'boolean':
				this.writeU8(val ? TAG.TRUE : TAG.FALSE);
				return;
			case 'number':
				if ((val | 0) === val && !Object.is(val, -0)) {
					this.writeU8(TAG.INT32);
					this.writeZigZag(val);
				} else {
					this.writeU8(TAG.FLOAT64);
					this.writeF64(val);
				}
				return;
			case 'string':
				this.writeStringInterned(val);
				return;
			case 'bigint': {
				this.writeU8(TAG.BIGINT);
				const str = textEncoder.encode(val.toString(16));
				this.writeVarUint(str.length);
				this.writeBytesRaw(str);
				return;
			}
			case 'function':
			case 'symbol':
				this.writeU8(TAG.UNDEFINED);
				return;
			case 'object':
				break;
		}

		if (val instanceof Uint8Array) {
			this.writeU8(TAG.BYTES);
			this.writeVarUint(val.byteLength);
			this.writeBytesRaw(val);
			return;
		}
		if (val instanceof ArrayBuffer) {
			const bytes = new Uint8Array(val);
			this.writeU8(TAG.BYTES);
			this.writeVarUint(bytes.byteLength);
			this.writeBytesRaw(bytes);
			return;
		}
		if (ArrayBuffer.isView(val)) {
			const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
			this.writeU8(TAG.BYTES);
			this.writeVarUint(bytes.byteLength);
			this.writeBytesRaw(bytes);
			return;
		}
		if (Array.isArray(val)) {
			this.writeU8(TAG.ARRAY);
			this.writeVarUint(val.length);
			for (let i = 0; i < val.length; i++) {
				this.writeValue(val[i], depth + 1);
			}
			return;
		}
		if (val instanceof Date) {
			this.writeU8(TAG.DATE);
			this.writeF64(val.getTime());
			return;
		}
		if (val instanceof RegExp) {
			this.writeU8(TAG.REGEXP);
			this.writeStringInterned(val.source);
			this.writeStringInterned(val.flags);
			return;
		}
		if (val instanceof Error) {
			this.writeU8(TAG.ERROR);
			this.writeStringInterned(val.name || 'Error');
			this.writeStringInterned(val.message || '');
			this.writeStringInterned(val.stack || '');
			return;
		}
		if (val instanceof Map) {
			this.writeU8(TAG.MAP);
			this.writeVarUint(val.size);
			for (const [k, v] of val) {
				this.writeValue(k, depth + 1);
				this.writeValue(v, depth + 1);
			}
			return;
		}
		if (val instanceof Set) {
			this.writeU8(TAG.SET);
			this.writeVarUint(val.size);
			for (const v of val) {
				this.writeValue(v, depth + 1);
			}
			return;
		}

		// Plain object.
		const keys = Object.keys(val as Record<string, unknown>);
		this.writeU8(TAG.OBJECT);
		this.writeVarUint(keys.length);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			this.writeStringInterned(k);
			this.writeValue((val as Record<string, unknown>)[k], depth + 1);
		}
	}

	finish(): Uint8Array {
		return this.buf.subarray(0, this.pos);
	}
}

class BinaryReader {
	private view: DataView;
	private pos = 0;
	private strings: string[] = [];

	constructor(private buf: Uint8Array) {
		this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	readU8(): number {
		if (this.pos >= this.buf.length) {
			throw new RangeError('WireProtocol: unexpected EOF');
		}
		return this.buf[this.pos++];
	}

	readVarUint(): number {
		let shift = 0;
		let result = 0;
		while (true) {
			const b = this.readU8();
			result |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) return result >>> 0;
			shift += 7;
			if (shift > 35) {
				throw new RangeError('WireProtocol: varint overflow');
			}
		}
	}

	readZigZag(): number {
		const zz = this.readVarUint();
		return (zz >>> 1) ^ -(zz & 1);
	}

	readF64(): number {
		if (this.pos + 8 > this.buf.length) {
			throw new RangeError('WireProtocol: truncated float64');
		}
		const v = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return v;
	}

	readStringTagged(): string {
		const tag = this.readU8();
		if (tag === TAG.STRING_REF) {
			const id = this.readVarUint();
			if (id >= this.strings.length) {
				throw new RangeError('WireProtocol: invalid string table ref');
			}
			return this.strings[id];
		}
		if (tag !== TAG.STRING) {
			throw new RangeError(`WireProtocol: expected string tag, got ${tag}`);
		}
		const len = this.readVarUint();
		if (this.pos + len > this.buf.length) {
			throw new RangeError('WireProtocol: truncated string');
		}
		const s = textDecoder.decode(this.buf.subarray(this.pos, this.pos + len));
		this.pos += len;
		this.strings.push(s);
		return s;
	}

	readValue(): unknown {
		const tag = this.readU8();
		switch (tag) {
			case TAG.UNDEFINED:
				return undefined;
			case TAG.NULL:
				return null;
			case TAG.FALSE:
				return false;
			case TAG.TRUE:
				return true;
			case TAG.INT32:
				return this.readZigZag();
			case TAG.FLOAT64:
				return this.readF64();
			case TAG.STRING: {
				const len = this.readVarUint();
				if (this.pos + len > this.buf.length) {
					throw new RangeError('WireProtocol: truncated string');
				}
				const s = textDecoder.decode(
					this.buf.subarray(this.pos, this.pos + len),
				);
				this.pos += len;
				this.strings.push(s);
				return s;
			}
			case TAG.STRING_REF: {
				const id = this.readVarUint();
				if (id >= this.strings.length) {
					throw new RangeError('WireProtocol: invalid string table ref');
				}
				return this.strings[id];
			}
			case TAG.BYTES: {
				const len = this.readVarUint();
				if (this.pos + len > this.buf.length) {
					throw new RangeError('WireProtocol: truncated bytes');
				}
				const slice = this.buf.slice(this.pos, this.pos + len);
				this.pos += len;
				return slice;
			}
			case TAG.ARRAY: {
				const len = this.readVarUint();
				const arr = new Array<unknown>(len);
				for (let i = 0; i < len; i++) {
					arr[i] = this.readValue();
				}
				return arr;
			}
			case TAG.OBJECT: {
				const len = this.readVarUint();
				const obj: Record<string, unknown> = {};
				for (let i = 0; i < len; i++) {
					const k = this.readStringTagged();
					const v = this.readValue();
					if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
						Object.defineProperty(obj, k, {
							value: v,
							writable: true,
							enumerable: true,
							configurable: true,
						});
					} else {
						obj[k] = v;
					}
				}
				return obj;
			}
			case TAG.BIGINT: {
				const len = this.readVarUint();
				const hex = textDecoder.decode(
					this.buf.subarray(this.pos, this.pos + len),
				);
				this.pos += len;
				return hex.startsWith('-')
					? -BigInt('0x' + hex.slice(1))
					: BigInt('0x' + hex);
			}
			case TAG.DATE:
				return new Date(this.readF64());
			case TAG.REGEXP: {
				const source = this.readStringTagged();
				const flags = this.readStringTagged();
				return new RegExp(source, flags);
			}
			case TAG.ERROR: {
				const name = this.readStringTagged();
				const message = this.readStringTagged();
				const stack = this.readStringTagged();
				const err = new Error(message);
				err.name = name;
				if (stack) err.stack = stack;
				return err;
			}
			case TAG.MAP: {
				const len = this.readVarUint();
				const map = new Map<unknown, unknown>();
				for (let i = 0; i < len; i++) {
					const k = this.readValue();
					const v = this.readValue();
					map.set(k, v);
				}
				return map;
			}
			case TAG.SET: {
				const len = this.readVarUint();
				const set = new Set<unknown>();
				for (let i = 0; i < len; i++) {
					set.add(this.readValue());
				}
				return set;
			}
			default:
				throw new RangeError(
					`WireProtocol: unknown value tag 0x${tag.toString(16)}`,
				);
		}
	}
}

// ---------------------------------------------------------------------------
// Public frame encoder / decoder / transfer helpers
// ---------------------------------------------------------------------------

/**
 * Encodes an opcode + arbitrary structured payload into a single transferable
 * binary ArrayBuffer (zero JSON). Automatically applies LZ4-style block
 * compression when beneficial.
 */
export function encodeWireFrame(
	opcode: WireOpcode,
	payload?: unknown,
	opts: WireEncodeOptions = {},
): ArrayBuffer {
	const seq = (opts.seq ?? 0) & 0xffff;
	const compress = opts.compress !== false;
	const threshold = opts.compressThreshold ?? 128;

	let rawPayload: Uint8Array;
	if (opcode === WIRE_OP.MUTATIONS && payload instanceof Uint8Array) {
		// Fast path: raw MutationRing binary batch skips TLV wrapping completely.
		rawPayload = payload;
	} else {
		const writer = new BinaryWriter();
		writer.writeValue(payload);
		rawPayload = writer.finish();
	}

	let body = rawPayload;
	let flags = opts.hasPorts ? WIRE_FLAG_HAS_PORTS : 0;

	if (compress && rawPayload.length >= threshold) {
		const compressed = lzCompress(rawPayload);
		if (compressed) {
			body = compressed;
			flags |= WIRE_FLAG_COMPRESSED;
		}
	}

	const frame = new Uint8Array(WIRE_HEADER_BYTES + body.length);
	const view = new DataView(frame.buffer);
	frame[0] = WIRE_MAGIC_0;
	frame[1] = WIRE_MAGIC_1;
	frame[2] = WIRE_VERSION;
	frame[3] = flags;
	frame[4] = opcode;
	frame[5] = 0;
	view.setUint16(6, seq, true);
	view.setUint32(8, rawPayload.length, true);
	frame.set(body, WIRE_HEADER_BYTES);
	return frame.buffer;
}

/**
 * Fast check whether an incoming `postMessage` value is a Stomp binary wire frame.
 */
export function isWireFrame(data: unknown): data is ArrayBuffer | Uint8Array {
	if (data instanceof ArrayBuffer) {
		if (data.byteLength < WIRE_HEADER_BYTES) return false;
		const u8 = new Uint8Array(data, 0, 3);
		return (
			u8[0] === WIRE_MAGIC_0 && u8[1] === WIRE_MAGIC_1 && u8[2] === WIRE_VERSION
		);
	}
	if (data instanceof Uint8Array) {
		return (
			data.byteLength >= WIRE_HEADER_BYTES &&
			data[0] === WIRE_MAGIC_0 &&
			data[1] === WIRE_MAGIC_1 &&
			data[2] === WIRE_VERSION
		);
	}
	return false;
}

/**
 * Decodes a binary wire frame (ArrayBuffer or Uint8Array) back into a typed
 * `WireFrame` object.
 */
export function decodeWireFrame<T = unknown>(
	input: ArrayBuffer | Uint8Array,
): WireFrame<T> {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
	if (bytes.byteLength < WIRE_HEADER_BYTES) {
		throw new RangeError('WireProtocol: frame shorter than header');
	}
	if (bytes[0] !== WIRE_MAGIC_0 || bytes[1] !== WIRE_MAGIC_1) {
		throw new RangeError('WireProtocol: invalid frame magic');
	}
	if (bytes[2] !== WIRE_VERSION) {
		throw new RangeError(`WireProtocol: unsupported version ${bytes[2]}`);
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const flags = bytes[3];
	const opcode = bytes[4] as WireOpcode;
	const seq = view.getUint16(6, true);
	const rawLen = view.getUint32(8, true);
	const compressed = (flags & WIRE_FLAG_COMPRESSED) !== 0;

	const bodySlice = bytes.subarray(WIRE_HEADER_BYTES);
	const rawPayload = compressed ? lzDecompress(bodySlice, rawLen) : bodySlice;

	if (!compressed && rawPayload.length !== rawLen) {
		throw new RangeError('WireProtocol: payload length mismatch');
	}

	let payload: unknown;
	if (opcode === WIRE_OP.MUTATIONS) {
		payload = compressed ? rawPayload : rawPayload.slice();
	} else {
		const reader = new BinaryReader(rawPayload);
		payload = reader.readValue();
	}

	return {
		opcode,
		seq,
		flags,
		compressed,
		payload: payload as T,
		wireBytes: bytes.byteLength,
		rawBytes: rawLen,
	};
}

/**
 * Encodes and posts a binary wire frame to any Worker or MessagePort target
 * using zero-copy ArrayBuffer transfer.
 */
export function sendWireFrame(
	target: WireMessageTarget,
	opcode: WireOpcode,
	payload?: unknown,
	ports?: MessagePort[],
	opts?: WireEncodeOptions,
): number {
	const hasPorts = Boolean(ports && ports.length > 0);
	const buf = encodeWireFrame(opcode, payload, { ...opts, hasPorts });
	const byteLength = buf.byteLength;
	const transfer: Transferable[] = [buf];
	if (ports && ports.length > 0) {
		for (let i = 0; i < ports.length; i++) {
			transfer.push(ports[i]);
		}
	}
	target.postMessage(buf, transfer);
	return byteLength;
}
