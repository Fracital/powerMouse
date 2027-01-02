import { lz4CompressWasm, lz4DecompressWasm } from './vdomCoreWasm';

// Lightweight zero-JSON binary wire protocol for worker-to-host and
// worker-to-worker MessagePort / postMessage communication.
//
// Values are encoded directly into a compact tag-length-value binary
// ArrayBuffer (varint/zigzag integers, per-frame string interning, raw
// Uint8Array embedding with zero base64) and transferred zero-copy via
// postMessage(buf, [buf]).

export const WIRE_MAGIC_0 = 0x53; // 'S'
export const WIRE_MAGIC_1 = 0x57; // 'W'
export const WIRE_VERSION = 1;
export const WIRE_HEADER_BYTES = 12;

export const WIRE_FLAG_HAS_PORTS = 1 << 1;
export const WIRE_FLAG_LZ4 = 1 << 2;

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
	SYNC_DIALOG: 0x15,
	MEDIA_CMD: 0x16,
	MEDIA_EVENT: 0x17,
	CANVAS_FRAME: 0x18,
	SYNC_LAYOUT: 0x19,
	CANVAS_TRANSFER: 0x1a,
	WS_CMD: 0x1b,
	WS_EVENT: 0x1c,
	CUSTOM: 0x7f,
} as const;

export type WireOpcode = (typeof WIRE_OP)[keyof typeof WIRE_OP];

export const SYNC_DIALOG_BUFFER_BYTES = 65536;
export const SYNC_DIALOG_HEADER_BYTES = 64;
export const SYNC_DIALOG_IDX_STATE = 0;
export const SYNC_DIALOG_IDX_RESULT_LEN = 1;
export const SYNC_DIALOG_IDX_TYPE = 2;
export const SYNC_DIALOG_STATE = {
	WAITING: 0,
	OK: 1,
	CANCEL: 2,
} as const;
export const SYNC_DIALOG_TYPE = {
	ALERT: 0,
	CONFIRM: 1,
	PROMPT: 2,
} as const;

export const SYNC_LAYOUT_BUFFER_BYTES = 16384;
export const SYNC_LAYOUT_HEADER_BYTES = 64;
export const SYNC_LAYOUT_IDX_STATE = 0;
export const SYNC_LAYOUT_IDX_LEN = 1;
export const SYNC_LAYOUT_STATE = {
	WAITING: 0,
	READY: 1,
	ERROR: 2,
} as const;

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
	/** Set WIRE_FLAG_HAS_PORTS in header. */
	hasPorts?: boolean;
	/**
	 * LZ4 block compression via `vdomCore.wasm` when smaller than raw.
	 * Defaults to `true` for `MUTATIONS` frames >= 256 bytes, `false` otherwise.
	 */
	compress?: boolean;
	/**
	 * When `true` for `WIRE_OP.MUTATIONS` with an uncompressed `Uint8Array`
	 * payload whose `byteOffset === WIRE_HEADER_BYTES` and covers the rest of
	 * its `ArrayBuffer`, write the 12-byte wire header in-place to avoid copying.
	 */
	inPlaceHeader?: boolean;
}

export interface WireFrame<T = unknown> {
	opcode: WireOpcode;
	seq: number;
	flags: number;
	payload: T;
	wireBytes: number;
	rawBytes: number;
}

export interface WireMessageTarget {
	postMessage(message: unknown, transfer?: Transferable[]): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const SHORT_ASCII_MAX = 28;

function decodeUtf8Slice(
	bytes: Uint8Array,
	start: number,
	len: number,
): string {
	if (len === 0) return '';
	if (len <= SHORT_ASCII_MAX) {
		let out = '';
		let i = 0;
		const end4 = len & ~3;
		for (; i < end4; i += 4) {
			const b0 = bytes[start + i];
			const b1 = bytes[start + i + 1];
			const b2 = bytes[start + i + 2];
			const b3 = bytes[start + i + 3];
			if ((b0 | b1 | b2 | b3) > 0x7f) {
				return textDecoder.decode(bytes.subarray(start, start + len));
			}
			out += String.fromCharCode(b0, b1, b2, b3);
		}
		for (; i < len; i++) {
			const b = bytes[start + i];
			if (b > 0x7f) {
				return textDecoder.decode(bytes.subarray(start, start + len));
			}
			out += String.fromCharCode(b);
		}
		return out;
	}
	return textDecoder.decode(bytes.subarray(start, start + len));
}

// Reusable scratch buffer so small/medium encodes avoid per-call allocations.
const DEFAULT_SCRATCH_BYTES = 4096;
const MAX_RETAINED_SCRATCH_BYTES = 256 * 1024;
const MAX_INTERNED_STRING_LEN = 256;
const GENERAL_COMPRESS_MIN_BYTES = 4096;

let scratchBuf = new Uint8Array(DEFAULT_SCRATCH_BYTES);
let scratchView = new DataView(scratchBuf.buffer);
const f64ReadScratch = new Uint8Array(8);
const f64ReadScratchView = new DataView(f64ReadScratch.buffer);
const sharedStrings = new Map<string, number>();

function ensureScratch(need: number): void {
	if (need <= scratchBuf.length) return;
	let next = scratchBuf.length * 2;
	while (next < need) next *= 2;
	const grown = new Uint8Array(next);
	if (wPos > 0) {
		grown.set(scratchBuf.subarray(0, wPos), 0);
	}
	scratchBuf = grown;
	scratchView = new DataView(scratchBuf.buffer);
}

function isBumpHeapRuntime(): boolean {
	return (
		typeof (globalThis as unknown as { __rw_lower_compartment_wasm?: unknown })
			.__rw_lower_compartment_wasm === 'function'
	);
}

// eslint-disable-next-line no-control-regex
const NON_ASCII_UTF8_RE = /[^\u0000-\u007f]/;
let utf8LenScratch: Uint8Array | null = null;

function utf8ByteLength(s: string): number {
	if (!NON_ASCII_UTF8_RE.test(s)) return s.length;
	if (!utf8LenScratch) utf8LenScratch = new Uint8Array(16384);
	let total = 0;
	let pos = 0;
	const len = s.length;
	while (pos < len) {
		const res = textEncoder.encodeInto(
			pos === 0 ? s : s.slice(pos),
			utf8LenScratch,
		);
		total += res.written;
		pos += res.read;
		if (res.read === 0) break;
	}
	return total;
}

function shrinkScratch(): void {
	if (!isBumpHeapRuntime() && scratchBuf.length > MAX_RETAINED_SCRATCH_BYTES) {
		scratchBuf = new Uint8Array(DEFAULT_SCRATCH_BYTES);
		scratchView = new DataView(scratchBuf.buffer);
	}
}

// ---------------------------------------------------------------------------
// Fast scratch-backed binary encoder (writes directly after 12-byte header)
// ---------------------------------------------------------------------------

let wPos = WIRE_HEADER_BYTES;

function writeU8(v: number): void {
	ensureScratch(wPos + 1);
	scratchBuf[wPos++] = v & 0xff;
}

function writeVarUint(v: number): void {
	let n = v >>> 0;
	ensureScratch(wPos + 5);
	while (n >= 0x80) {
		scratchBuf[wPos++] = (n & 0x7f) | 0x80;
		n >>>= 7;
	}
	scratchBuf[wPos++] = n;
}

function writeZigZag(v: number): void {
	const zz = ((v << 1) ^ (v >> 31)) >>> 0;
	writeVarUint(zz);
}

function writeF64(v: number): void {
	ensureScratch(wPos + 8);
	scratchView.setFloat64(wPos, v, true);
	wPos += 8;
}

function writeBytesRaw(bytes: Uint8Array): void {
	ensureScratch(wPos + bytes.length);
	scratchBuf.set(bytes, wPos);
	wPos += bytes.length;
}

let internEnabled = true;

function writeStringInterned(s: string): void {
	const len = s.length;
	if (internEnabled && len <= MAX_INTERNED_STRING_LEN) {
		const existing = sharedStrings.get(s);
		if (existing !== undefined) {
			writeU8(TAG.STRING_REF);
			writeVarUint(existing);
			return;
		}
		const id = sharedStrings.size;
		sharedStrings.set(s, id);
	}
	writeU8(TAG.STRING);
	if (len <= SHORT_ASCII_MAX) {
		ensureScratch(wPos + 1 + len);
		const start = wPos + 1;
		let i = 0;
		for (; i < len; i++) {
			const c = s.charCodeAt(i);
			if (c > 0x7f) break;
			scratchBuf[start + i] = c;
		}
		if (i === len) {
			scratchBuf[wPos] = len;
			wPos = start + len;
			return;
		}
	}
	if (len > SHORT_ASCII_MAX) {
		// Encode directly into scratchBuf with worst-case UTF-8 reservation (len * 3)
		// to skip the 2-pass JS charCodeAt length + copy loops.
		const headerBytes = len * 3 < 0x80 ? 1 : len * 3 < 0x4000 ? 2 : 3;
		const reserve = len * 3;
		ensureScratch(wPos + 5 + reserve);
		const headerPos = wPos;
		const dataStart = headerPos + headerBytes;
		const { written } = textEncoder.encodeInto(
			s,
			scratchBuf.subarray(dataStart, dataStart + reserve),
		);
		const actualHeaderBytes =
			written < 0x80
				? 1
				: written < 0x4000
					? 2
					: written < 0x200000
						? 3
						: written < 0x10000000
							? 4
							: 5;
		if (actualHeaderBytes !== headerBytes) {
			scratchBuf.copyWithin(
				headerPos + actualHeaderBytes,
				dataStart,
				dataStart + written,
			);
		}
		wPos = headerPos;
		writeVarUint(written);
		wPos = headerPos + actualHeaderBytes + written;
		return;
	}
	const byteLen = utf8ByteLength(s);
	writeVarUint(byteLen);
	ensureScratch(wPos + byteLen);
	if (byteLen === len && len < 64) {
		for (let i = 0; i < len; i++) {
			scratchBuf[wPos + i] = s.charCodeAt(i);
		}
	} else {
		textEncoder.encodeInto(s, scratchBuf.subarray(wPos, wPos + byteLen));
	}
	wPos += byteLen;
}

function writeValue(val: unknown, depth = 0): void {
	if (depth > 64) {
		writeU8(TAG.UNDEFINED);
		return;
	}
	if (val === undefined) {
		writeU8(TAG.UNDEFINED);
		return;
	}
	if (val === null) {
		writeU8(TAG.NULL);
		return;
	}
	switch (typeof val) {
		case 'boolean':
			writeU8(val ? TAG.TRUE : TAG.FALSE);
			return;
		case 'number':
			if ((val | 0) === val && (val !== 0 || 1 / val > 0)) {
				writeU8(TAG.INT32);
				writeZigZag(val);
			} else {
				writeU8(TAG.FLOAT64);
				writeF64(val);
			}
			return;
		case 'string':
			writeStringInterned(val);
			return;
		case 'bigint': {
			writeU8(TAG.BIGINT);
			const str = val.toString(16);
			writeVarUint(str.length);
			ensureScratch(wPos + str.length);
			for (let i = 0; i < str.length; i++) {
				scratchBuf[wPos++] = str.charCodeAt(i);
			}
			return;
		}
		case 'function':
		case 'symbol':
			writeU8(TAG.UNDEFINED);
			return;
		case 'object':
			break;
	}

	if (val instanceof Uint8Array) {
		writeU8(TAG.BYTES);
		writeVarUint(val.byteLength);
		writeBytesRaw(val);
		return;
	}
	if (val instanceof ArrayBuffer) {
		const bytes = new Uint8Array(val);
		writeU8(TAG.BYTES);
		writeVarUint(bytes.byteLength);
		writeBytesRaw(bytes);
		return;
	}
	if (ArrayBuffer.isView(val)) {
		const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
		writeU8(TAG.BYTES);
		writeVarUint(bytes.byteLength);
		writeBytesRaw(bytes);
		return;
	}
	if (Array.isArray(val)) {
		writeU8(TAG.ARRAY);
		writeVarUint(val.length);
		for (let i = 0; i < val.length; i++) {
			writeValue(val[i], depth + 1);
		}
		return;
	}
	const proto = Object.getPrototypeOf(val);
	if (proto !== Object.prototype && proto !== null) {
		if (val instanceof Date) {
			writeU8(TAG.DATE);
			writeF64(val.getTime());
			return;
		}
		if (val instanceof RegExp) {
			writeU8(TAG.REGEXP);
			writeStringInterned(val.source);
			writeStringInterned(val.flags);
			return;
		}
		if (val instanceof Error) {
			writeU8(TAG.ERROR);
			writeStringInterned(val.name || 'Error');
			writeStringInterned(val.message || '');
			writeStringInterned(val.stack || '');
			return;
		}
		if (val instanceof Map) {
			writeU8(TAG.MAP);
			writeVarUint(val.size);
			for (const [k, v] of val) {
				writeValue(k, depth + 1);
				writeValue(v, depth + 1);
			}
			return;
		}
		if (val instanceof Set) {
			writeU8(TAG.SET);
			writeVarUint(val.size);
			for (const v of val) {
				writeValue(v, depth + 1);
			}
			return;
		}
	}

	const obj = val as Record<string, unknown>;
	writeU8(TAG.OBJECT);
	const countPos = wPos;
	writeU8(0);
	let count = 0;
	const checkOwn = proto !== null;
	for (const k in obj) {
		if (checkOwn && !Object.prototype.hasOwnProperty.call(obj, k)) continue;
		writeStringInterned(k);
		writeValue(obj[k], depth + 1);
		count++;
	}
	if (count < 128) {
		scratchBuf[countPos] = count;
	} else {
		let extra = 0;
		let tmp = count;
		while (tmp >= 128) {
			tmp >>>= 7;
			extra++;
		}
		const endPos = wPos;
		ensureScratch(endPos + extra);
		scratchBuf.copyWithin(countPos + 1 + extra, countPos + 1, endPos);
		wPos = countPos;
		writeVarUint(count);
		wPos = endPos + extra;
	}
}

// ---------------------------------------------------------------------------
// Binary reader
// ---------------------------------------------------------------------------

class BinaryReader {
	private pos = 0;
	private strings: string[] = [];

	constructor(private buf: Uint8Array) {}

	readU8(): number {
		if (this.pos >= this.buf.length) {
			throw new RangeError('WireProtocol: unexpected EOF');
		}
		return this.buf[this.pos++];
	}

	readVarUint(): number {
		const buf = this.buf;
		const len = buf.length;
		let pos = this.pos;
		if (pos >= len) {
			throw new RangeError('WireProtocol: unexpected EOF');
		}
		const b0 = buf[pos++];
		if (b0 < 0x80) {
			this.pos = pos;
			return b0;
		}
		let result = b0 & 0x7f;
		let shift = 7;
		while (true) {
			if (pos >= len) {
				this.pos = pos;
				throw new RangeError('WireProtocol: unexpected EOF');
			}
			const b = buf[pos++];
			if (shift === 28 && (b & 0xf0) !== 0) {
				this.pos = pos;
				throw new RangeError('WireProtocol: varint overflow');
			}
			result |= (b & 0x7f) << shift;
			if ((b & 0x80) === 0) {
				this.pos = pos;
				return result >>> 0;
			}
			shift += 7;
		}
	}

	readZigZag(): number {
		const zz = this.readVarUint();
		return (zz >>> 1) ^ -(zz & 1);
	}

	readF64(): number {
		const pos = this.pos;
		const buf = this.buf;
		if (pos + 8 > buf.length) {
			throw new RangeError('WireProtocol: truncated float64');
		}
		f64ReadScratch[0] = buf[pos];
		f64ReadScratch[1] = buf[pos + 1];
		f64ReadScratch[2] = buf[pos + 2];
		f64ReadScratch[3] = buf[pos + 3];
		f64ReadScratch[4] = buf[pos + 4];
		f64ReadScratch[5] = buf[pos + 5];
		f64ReadScratch[6] = buf[pos + 6];
		f64ReadScratch[7] = buf[pos + 7];
		this.pos = pos + 8;
		return f64ReadScratchView.getFloat64(0, true);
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
		if (len > this.buf.length - this.pos) {
			throw new RangeError('WireProtocol: truncated string');
		}
		const s = decodeUtf8Slice(this.buf, this.pos, len);
		this.pos += len;
		if (s.length <= MAX_INTERNED_STRING_LEN) {
			this.strings.push(s);
		}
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
				if (len > this.buf.length - this.pos) {
					throw new RangeError('WireProtocol: truncated string');
				}
				const s = decodeUtf8Slice(this.buf, this.pos, len);
				this.pos += len;
				if (s.length <= MAX_INTERNED_STRING_LEN) {
					this.strings.push(s);
				}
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
				if (len > this.buf.length - this.pos) {
					throw new RangeError('WireProtocol: truncated bytes');
				}
				const slice = this.buf.slice(this.pos, this.pos + len);
				this.pos += len;
				return slice;
			}
			case TAG.ARRAY: {
				const len = this.readVarUint();
				if (len > this.buf.length - this.pos) {
					throw new RangeError('WireProtocol: truncated array');
				}
				const arr = new Array<unknown>(len);
				for (let i = 0; i < len; i++) {
					arr[i] = this.readValue();
				}
				return arr;
			}
			case TAG.OBJECT: {
				const len = this.readVarUint();
				if (len > (this.buf.length - this.pos) >>> 1) {
					throw new RangeError('WireProtocol: truncated object');
				}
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
				if (len > this.buf.length - this.pos) {
					throw new RangeError('WireProtocol: truncated bigint');
				}
				const hex = decodeUtf8Slice(this.buf, this.pos, len);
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
				if (len > (this.buf.length - this.pos) >>> 1) {
					throw new RangeError('WireProtocol: truncated map');
				}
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
				if (len > this.buf.length - this.pos) {
					throw new RangeError('WireProtocol: truncated set');
				}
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
 * Encodes an opcode + structured payload into a single transferable binary
 * ArrayBuffer (zero JSON, zero compression overhead).
 */
function shouldInternRootObject(obj: Record<string, unknown>): boolean {
	for (const k in obj) {
		if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
		const v = obj[k];
		if (Array.isArray(v)) {
			if (v.length >= 2) return true;
			continue;
		}
		if (
			v !== null &&
			typeof v === 'object' &&
			(Object.getPrototypeOf(v) === Object.prototype ||
				Object.getPrototypeOf(v) === null)
		) {
			const child = v as Record<string, unknown>;
			for (const ck in child) {
				if (!Object.prototype.hasOwnProperty.call(child, ck)) continue;
				const cv = child[ck];
				if (Array.isArray(cv) && cv.length >= 2) return true;
			}
		}
	}
	return false;
}

export function encodeWireFrame(
	opcode: WireOpcode,
	payload?: unknown,
	opts: WireEncodeOptions | null = {},
): ArrayBuffer {
	const safeOpts = opts ?? {};
	const seq = (safeOpts.seq ?? 0) & 0xffff;
	const flags = safeOpts.hasPorts ? WIRE_FLAG_HAS_PORTS : 0;

	if (opcode === WIRE_OP.MUTATIONS && payload instanceof Uint8Array) {
		const rawLen = payload.byteLength;
		let body: Uint8Array = payload;
		let outFlags = flags;
		if (safeOpts.compress !== false && rawLen >= 256) {
			const compressed = lz4CompressWasm(payload);
			if (compressed && compressed.byteLength < rawLen) {
				body = compressed;
				outFlags |= WIRE_FLAG_LZ4;
			}
		}
		if (
			safeOpts.inPlaceHeader === true &&
			body === payload &&
			payload.byteOffset === WIRE_HEADER_BYTES &&
			payload.byteOffset + payload.byteLength === payload.buffer.byteLength &&
			payload.buffer instanceof ArrayBuffer
		) {
			const header = new Uint8Array(payload.buffer, 0, WIRE_HEADER_BYTES);
			header[0] = WIRE_MAGIC_0;
			header[1] = WIRE_MAGIC_1;
			header[2] = WIRE_VERSION;
			header[3] = outFlags;
			header[4] = opcode;
			header[5] = 0;
			header[6] = seq & 0xff;
			header[7] = (seq >>> 8) & 0xff;
			header[8] = rawLen & 0xff;
			header[9] = (rawLen >>> 8) & 0xff;
			header[10] = (rawLen >>> 16) & 0xff;
			header[11] = (rawLen >>> 24) & 0xff;
			return payload.buffer;
		}
		const frame = new Uint8Array(WIRE_HEADER_BYTES + body.byteLength);
		frame[0] = WIRE_MAGIC_0;
		frame[1] = WIRE_MAGIC_1;
		frame[2] = WIRE_VERSION;
		frame[3] = outFlags;
		frame[4] = opcode;
		frame[5] = 0;
		frame[6] = seq & 0xff;
		frame[7] = (seq >>> 8) & 0xff;
		frame[8] = rawLen & 0xff;
		frame[9] = (rawLen >>> 8) & 0xff;
		frame[10] = (rawLen >>> 16) & 0xff;
		frame[11] = (rawLen >>> 24) & 0xff;
		frame.set(body, WIRE_HEADER_BYTES);
		return frame.buffer;
	}

	if (internEnabled) sharedStrings.clear();
	wPos = WIRE_HEADER_BYTES;
	try {
		if (
			payload !== null &&
			typeof payload === 'object' &&
			!Array.isArray(payload) &&
			(Object.getPrototypeOf(payload) === Object.prototype ||
				Object.getPrototypeOf(payload) === null)
		) {
			if (shouldInternRootObject(payload as Record<string, unknown>)) {
				internEnabled = true;
				sharedStrings.clear();
			} else {
				internEnabled = false;
			}
			writeValue(payload, 0);
		} else {
			internEnabled = true;
			sharedStrings.clear();
			writeValue(payload, 0);
		}

		const totalLen = wPos;
		const rawLen = totalLen - WIRE_HEADER_BYTES;
		if (safeOpts.compress === true && rawLen >= GENERAL_COMPRESS_MIN_BYTES) {
			const rawBody = scratchBuf.subarray(WIRE_HEADER_BYTES, totalLen);
			const compressed = lz4CompressWasm(rawBody);
			if (compressed && compressed.byteLength < rawLen) {
				const frame = new Uint8Array(WIRE_HEADER_BYTES + compressed.byteLength);
				frame[0] = WIRE_MAGIC_0;
				frame[1] = WIRE_MAGIC_1;
				frame[2] = WIRE_VERSION;
				frame[3] = flags | WIRE_FLAG_LZ4;
				frame[4] = opcode;
				frame[5] = 0;
				frame[6] = seq & 0xff;
				frame[7] = (seq >>> 8) & 0xff;
				frame[8] = rawLen & 0xff;
				frame[9] = (rawLen >>> 8) & 0xff;
				frame[10] = (rawLen >>> 16) & 0xff;
				frame[11] = (rawLen >>> 24) & 0xff;
				frame.set(compressed, WIRE_HEADER_BYTES);
				return frame.buffer;
			}
		}

		scratchBuf[0] = WIRE_MAGIC_0;
		scratchBuf[1] = WIRE_MAGIC_1;
		scratchBuf[2] = WIRE_VERSION;
		scratchBuf[3] = flags;
		scratchBuf[4] = opcode;
		scratchBuf[5] = 0;
		scratchView.setUint16(6, seq, true);
		scratchView.setUint32(8, rawLen, true);

		return scratchBuf.slice(0, totalLen).buffer;
	} finally {
		sharedStrings.clear();
		shrinkScratch();
	}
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

	const flags = bytes[3];
	const opcode = bytes[4] as WireOpcode;
	const seq = bytes[6] | (bytes[7] << 8);
	const rawLen =
		(bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24)) >>> 0;

	const bodySlice = bytes.subarray(WIRE_HEADER_BYTES);
	let decodedBody: Uint8Array;
	if ((flags & WIRE_FLAG_LZ4) !== 0) {
		const inflated = lz4DecompressWasm(bodySlice, Math.max(rawLen, 1024));
		if (!inflated || inflated.byteLength !== rawLen) {
			throw new RangeError('WireProtocol: LZ4 decompression mismatch');
		}
		decodedBody = inflated;
	} else {
		if (bodySlice.length !== rawLen) {
			throw new RangeError('WireProtocol: payload length mismatch');
		}
		decodedBody = bodySlice;
	}

	let payload: unknown;
	if (opcode === WIRE_OP.MUTATIONS) {
		payload = decodedBody;
	} else {
		const reader = new BinaryReader(decodedBody);
		payload = reader.readValue();
	}

	return {
		opcode,
		seq,
		flags,
		payload: payload as T,
		wireBytes: bytes.byteLength,
		rawBytes: rawLen,
	};
}

/**
 * Encodes and posts a binary wire frame to any Worker or MessagePort target
 * using zero-copy ArrayBuffer transfer.
 */
const OPTS_NO_PORTS: WireEncodeOptions = { hasPorts: false };
const OPTS_HAS_PORTS: WireEncodeOptions = { hasPorts: true };

export function sendWireFrame(
	target: WireMessageTarget,
	opcode: WireOpcode,
	payload?: unknown,
	ports?: MessagePort[],
	opts?: WireEncodeOptions,
): number {
	const hasPorts = Boolean(ports && ports.length > 0);
	const buf = encodeWireFrame(
		opcode,
		payload,
		opts ? { ...opts, hasPorts } : hasPorts ? OPTS_HAS_PORTS : OPTS_NO_PORTS,
	);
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
