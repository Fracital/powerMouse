// Compact binary mutation command stream with SharedArrayBuffer + Atomics ring
// buffer when crossOriginIsolated, automatic transferable ArrayBuffer fallback,
// and a shared layout geometry cache.

export const MUTATION_OP = {
	CREATE_EL: 1,
	CREATE_TEXT: 2,
	SET_ATTR: 3,
	REMOVE_ATTR: 4,
	APPEND: 5,
	INSERT_BEFORE: 6,
	REMOVE: 7,
	SET_TEXT: 8,
	SET_STYLE: 9,
	SET_SHEET: 10,
} as const;

export type MutationCommand =
	| { op: typeof MUTATION_OP.CREATE_EL; nodeId: number; tagName: string }
	| { op: typeof MUTATION_OP.CREATE_TEXT; nodeId: number; text: string }
	| {
			op: typeof MUTATION_OP.SET_ATTR;
			nodeId: number;
			name: string;
			value: string;
	  }
	| { op: typeof MUTATION_OP.REMOVE_ATTR; nodeId: number; name: string }
	| { op: typeof MUTATION_OP.APPEND; parentId: number; childId: number }
	| {
			op: typeof MUTATION_OP.INSERT_BEFORE;
			parentId: number;
			childId: number;
			refId: number;
	  }
	| { op: typeof MUTATION_OP.REMOVE; parentId: number; childId: number }
	| { op: typeof MUTATION_OP.SET_TEXT; nodeId: number; text: string }
	| {
			op: typeof MUTATION_OP.SET_STYLE;
			nodeId: number;
			name: string;
			value: string;
	  }
	| { op: typeof MUTATION_OP.SET_SHEET; sheetId: number; cssText: string };

const HEADER_INTS = 4;
const HEADER_BYTES = HEADER_INTS * 4;
const IDX_WRITE = 0;
const IDX_READ = 1;
const IDX_CAPACITY = 2;
const IDX_DROPPED = 3;

const SHORT_ASCII_MAX = 48;
const SHORT_DECODE_ASCII_MAX = 24;

const DEFAULT_BATCH_SCRATCH_BYTES = 8192;
const DEFAULT_SAB_DRAIN_SCRATCH_BYTES = 4096;
const DEFAULT_COALESCE_SKIP_BYTES = 1024;
const MAX_RETAINED_SCRATCH_BYTES = 256 * 1024;

function isBumpHeapRuntime(): boolean {
	return (
		typeof (globalThis as unknown as { __rw_lower_compartment_wasm?: unknown })
			.__rw_lower_compartment_wasm === 'function'
	);
}

let sharedEncoder: TextEncoder | null = null;
let sharedDecoder: TextDecoder | null = null;
const shortAsciiScratchA = new Uint8Array(SHORT_ASCII_MAX);
const shortAsciiScratchB = new Uint8Array(SHORT_ASCII_MAX);
let batchScratch = new Uint8Array(DEFAULT_BATCH_SCRATCH_BYTES);
let batchScratchAt9 = batchScratch.subarray(9);
let sabDrainScratch = new Uint8Array(DEFAULT_SAB_DRAIN_SCRATCH_BYTES);
let coalesceSkipScratch = new Uint8Array(DEFAULT_COALESCE_SKIP_BYTES);

const coalesceTextLastIdx = new Map<number, number>();
const coalesceSheetLastIdx = new Map<number, number>();
const coalesceAttrFirst = new Map<number, number>();
const coalesceAttrMulti = new Map<number, Map<string, number>>();
const coalesceStyleFirst = new Map<number, number>();
const coalesceStyleMulti = new Map<number, Map<string, number>>();
const coalesceInnerMapPool: Map<string, number>[] = [];

function isBlankAttrName(name: unknown): boolean {
	if (typeof name !== 'string') return true;
	const len = name.length;
	if (len === 0) return true;
	const first = name.charCodeAt(0);
	if (first > 32 && first !== 160 && first < 0x1680) return false;
	return name.trim().length === 0;
}

function acquireInnerMap(): Map<string, number> {
	return coalesceInnerMapPool.pop() ?? new Map<string, number>();
}

function releaseMultiMap(multi: Map<number, Map<string, number>>): void {
	if (multi.size === 0) return;
	for (const inner of multi.values()) {
		inner.clear();
		if (coalesceInnerMapPool.length < 256) {
			coalesceInnerMapPool.push(inner);
		}
	}
	multi.clear();
}

function resetCoalesceMaps(): void {
	if (coalesceTextLastIdx.size > 0) coalesceTextLastIdx.clear();
	if (coalesceSheetLastIdx.size > 0) coalesceSheetLastIdx.clear();
	if (coalesceAttrFirst.size > 0) coalesceAttrFirst.clear();
	if (coalesceAttrMulti.size > 0) releaseMultiMap(coalesceAttrMulti);
	if (coalesceStyleFirst.size > 0) coalesceStyleFirst.clear();
	if (coalesceStyleMulti.size > 0) releaseMultiMap(coalesceStyleMulti);
}

function trackCoalesceKeyedOp(
	commands: readonly MutationCommand[],
	idx: number,
	nodeId: number,
	name: string,
	firstMap: Map<number, number>,
	multiMap: Map<number, Map<string, number>>,
): boolean {
	const multi = multiMap.get(nodeId);
	if (multi !== undefined) {
		const prevIdx = multi.get(name);
		multi.set(name, idx);
		if (prevIdx !== undefined) {
			coalesceSkipScratch[prevIdx] = 1;
			return true;
		}
		return false;
	}
	const prevIdx = firstMap.get(nodeId);
	if (prevIdx === undefined) {
		firstMap.set(nodeId, idx);
		return false;
	}
	const prevName = (commands[prevIdx] as { name: string }).name;
	if (prevName === name) {
		coalesceSkipScratch[prevIdx] = 1;
		firstMap.set(nodeId, idx);
		return true;
	}
	const promoted = acquireInnerMap();
	promoted.set(prevName, prevIdx);
	promoted.set(name, idx);
	firstMap.delete(nodeId);
	multiMap.set(nodeId, promoted);
	return false;
}

/**
 * Coalesces redundant attribute, text, style, and stylesheet writes within
 * contiguous non-structural runs while preserving exact ordering around
 * structural DOM mutations (`CREATE_*`, `APPEND`, `INSERT_BEFORE`, `REMOVE`).
 */
export function coalesceMutationBatch(
	commands: readonly MutationCommand[],
): MutationCommand[] {
	const len = commands.length;
	if (len === 0) return commands as MutationCommand[];
	if (len === 1) {
		const only = commands[0];
		if (
			(only.op === MUTATION_OP.SET_ATTR ||
				only.op === MUTATION_OP.REMOVE_ATTR) &&
			isBlankAttrName(only.name)
		) {
			return [];
		}
		return commands as MutationCommand[];
	}

	try {
		if (len > coalesceSkipScratch.length) {
			let next = coalesceSkipScratch.length * 2;
			while (next < len) next *= 2;
			coalesceSkipScratch = new Uint8Array(next);
		}
		coalesceSkipScratch.fill(0, 0, len);

		let dropped = 0;
		for (let i = 0; i < len; i++) {
			const cmd = commands[i];
			switch (cmd.op) {
				case MUTATION_OP.SET_ATTR:
				case MUTATION_OP.REMOVE_ATTR: {
					if (isBlankAttrName(cmd.name)) {
						coalesceSkipScratch[i] = 1;
						dropped++;
						break;
					}
					if (
						trackCoalesceKeyedOp(
							commands,
							i,
							cmd.nodeId,
							cmd.name,
							coalesceAttrFirst,
							coalesceAttrMulti,
						)
					) {
						dropped++;
					}
					break;
				}
				case MUTATION_OP.SET_TEXT: {
					const prev = coalesceTextLastIdx.get(cmd.nodeId);
					if (prev !== undefined) {
						coalesceSkipScratch[prev] = 1;
						dropped++;
					}
					coalesceTextLastIdx.set(cmd.nodeId, i);
					break;
				}
				case MUTATION_OP.SET_STYLE: {
					if (
						trackCoalesceKeyedOp(
							commands,
							i,
							cmd.nodeId,
							cmd.name,
							coalesceStyleFirst,
							coalesceStyleMulti,
						)
					) {
						dropped++;
					}
					break;
				}
				case MUTATION_OP.SET_SHEET: {
					const prev = coalesceSheetLastIdx.get(cmd.sheetId);
					if (prev !== undefined) {
						coalesceSkipScratch[prev] = 1;
						dropped++;
					}
					coalesceSheetLastIdx.set(cmd.sheetId, i);
					break;
				}
				case MUTATION_OP.CREATE_EL:
				case MUTATION_OP.CREATE_TEXT:
				case MUTATION_OP.APPEND:
				case MUTATION_OP.INSERT_BEFORE:
				case MUTATION_OP.REMOVE:
				default: {
					resetCoalesceMaps();
					break;
				}
			}
		}

		resetCoalesceMaps();
		if (dropped === 0) return commands as MutationCommand[];

		const out = new Array<MutationCommand>(len - dropped);
		let outIdx = 0;
		for (let i = 0; i < len; i++) {
			if (coalesceSkipScratch[i] === 0) {
				out[outIdx++] = commands[i];
			}
		}
		return out;
	} finally {
		resetCoalesceMaps();
		if (
			!isBumpHeapRuntime() &&
			coalesceSkipScratch.length > MAX_RETAINED_SCRATCH_BYTES
		) {
			coalesceSkipScratch = new Uint8Array(DEFAULT_COALESCE_SKIP_BYTES);
		}
	}
}

function ensureBatchScratch(need: number, copyLen: number): void {
	if (!Number.isFinite(need) || need <= batchScratch.length) return;
	let next = batchScratch.length * 2;
	while (next < need) next *= 2;
	const grown = new Uint8Array(next);
	if (copyLen > 0) {
		grown.set(batchScratch.subarray(0, copyLen), 0);
	}
	batchScratch = grown;
	batchScratchAt9 = batchScratch.subarray(9);
}

function shrinkBatchScratch(): void {
	if (
		!isBumpHeapRuntime() &&
		batchScratch.length > MAX_RETAINED_SCRATCH_BYTES
	) {
		batchScratch = new Uint8Array(DEFAULT_BATCH_SCRATCH_BYTES);
		batchScratchAt9 = batchScratch.subarray(9);
	}
}

function ensureSabDrainScratch(need: number): void {
	if (!Number.isFinite(need) || need <= sabDrainScratch.length) return;
	let next = sabDrainScratch.length * 2;
	while (next < need) next *= 2;
	sabDrainScratch = new Uint8Array(next);
}

function shrinkSabDrainScratch(): void {
	if (
		!isBumpHeapRuntime() &&
		sabDrainScratch.length > MAX_RETAINED_SCRATCH_BYTES
	) {
		sabDrainScratch = new Uint8Array(DEFAULT_SAB_DRAIN_SCRATCH_BYTES);
	}
}

function estimateCommandPayloadBytes(cmd: MutationCommand): number {
	switch (cmd.op) {
		case MUTATION_OP.CREATE_EL:
			return 9 + cmd.tagName.length;
		case MUTATION_OP.CREATE_TEXT:
		case MUTATION_OP.SET_TEXT:
			return 9 + cmd.text.length;
		case MUTATION_OP.SET_ATTR:
		case MUTATION_OP.SET_STYLE:
			return 13 + cmd.name.length + cmd.value.length;
		case MUTATION_OP.REMOVE_ATTR:
			return 9 + cmd.name.length;
		case MUTATION_OP.APPEND:
		case MUTATION_OP.REMOVE:
			return 9;
		case MUTATION_OP.INSERT_BEFORE:
			return 13;
		case MUTATION_OP.SET_SHEET:
			return 9 + cmd.cssText.length;
	}
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
	buf[off] = val & 0xff;
	buf[off + 1] = (val >>> 8) & 0xff;
	buf[off + 2] = (val >>> 16) & 0xff;
	buf[off + 3] = (val >>> 24) & 0xff;
}

function readU32LE(buf: Uint8Array, off: number): number {
	return (
		(buf[off] |
			(buf[off + 1] << 8) |
			(buf[off + 2] << 16) |
			(buf[off + 3] << 24)) >>>
		0
	);
}

function encodeUtf8IntoScratch(str: string, scratch: Uint8Array): Uint8Array {
	const len = str.length;
	if (len === 0) return scratch.subarray(0, 0);
	if (len <= SHORT_ASCII_MAX) {
		let i = 0;
		for (; i < len; i++) {
			const c = str.charCodeAt(i);
			if (c > 0x7f) break;
			scratch[i] = c;
		}
		if (i === len) return scratch.subarray(0, len);
	}
	if (!sharedEncoder) sharedEncoder = new TextEncoder();
	const maxBytes = len * 3;
	if (maxBytes <= MAX_RETAINED_SCRATCH_BYTES) {
		ensureBatchScratch(maxBytes, 0);
		const res = sharedEncoder.encodeInto(str, batchScratch);
		return batchScratch.subarray(0, res.written ?? 0);
	}
	return sharedEncoder.encode(str);
}

function decodeUtf8Slice(
	bytes: Uint8Array,
	start: number,
	len: number,
): string {
	if (len === 0) return '';
	if (len <= SHORT_DECODE_ASCII_MAX) {
		let out = '';
		let i = 0;
		const end4 = len & ~3;
		for (; i < end4; i += 4) {
			const b0 = bytes[start + i];
			const b1 = bytes[start + i + 1];
			const b2 = bytes[start + i + 2];
			const b3 = bytes[start + i + 3];
			if ((b0 | b1 | b2 | b3) > 0x7f) {
				if (!sharedDecoder) sharedDecoder = new TextDecoder();
				return sharedDecoder.decode(bytes.subarray(start, start + len));
			}
			out += String.fromCharCode(b0, b1, b2, b3);
		}
		for (; i < len; i++) {
			const b = bytes[start + i];
			if (b > 0x7f) {
				if (!sharedDecoder) sharedDecoder = new TextDecoder();
				return sharedDecoder.decode(bytes.subarray(start, start + len));
			}
			out += String.fromCharCode(b);
		}
		return out;
	}
	if (!sharedDecoder) sharedDecoder = new TextDecoder();
	return sharedDecoder.decode(bytes.subarray(start, start + len));
}

function normalizeBatchStr(str: unknown): string {
	return typeof str === 'string'
		? str
		: str === null || str === undefined
			? ''
			: String(str);
}

function utf8ByteLength(s: string): number {
	const len = s.length;
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c <= 0x7f) {
			bytes += 1;
		} else if (c <= 0x7ff) {
			bytes += 2;
		} else if (c >= 0xd800 && c <= 0xdbff) {
			if (i + 1 < len) {
				const c2 = s.charCodeAt(i + 1);
				if (c2 >= 0xdc00 && c2 <= 0xdfff) {
					bytes += 4;
					i++;
					continue;
				}
			}
			bytes += 3;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function writeBatchStr(pos: number, str: string): number {
	const s = normalizeBatchStr(str);
	const len = s.length;
	if (len === 0) {
		ensureBatchScratch(pos + 4, pos);
		writeU32LE(batchScratch, pos, 0);
		return pos + 4;
	}
	if (len <= SHORT_ASCII_MAX) {
		ensureBatchScratch(pos + 4 + len, pos);
		const start = pos + 4;
		let i = 0;
		for (; i < len; i++) {
			const c = s.charCodeAt(i);
			if (c > 0x7f) break;
			batchScratch[start + i] = c;
		}
		if (i === len) {
			writeU32LE(batchScratch, pos, len);
			return start + len;
		}
	}
	const maxBytes = len * 3;
	if (maxBytes <= MAX_RETAINED_SCRATCH_BYTES) {
		ensureBatchScratch(pos + 4 + maxBytes, pos);
		if (!sharedEncoder) sharedEncoder = new TextEncoder();
		const res = sharedEncoder.encodeInto(
			s,
			pos === 5
				? batchScratchAt9
				: batchScratch.subarray(pos + 4, pos + 4 + maxBytes),
		);
		const byteLen = res.written ?? 0;
		writeU32LE(batchScratch, pos, byteLen);
		return pos + 4 + byteLen;
	}
	const exactBytes = utf8ByteLength(s);
	ensureBatchScratch(pos + 4 + exactBytes, pos);
	if (!sharedEncoder) sharedEncoder = new TextEncoder();
	const res = sharedEncoder.encodeInto(
		s,
		batchScratch.subarray(pos + 4, pos + 4 + exactBytes),
	);
	const byteLen = res.written ?? 0;
	writeU32LE(batchScratch, pos, byteLen);
	return pos + 4 + byteLen;
}

function writeBatchCommand(pos: number, cmd: MutationCommand): number {
	switch (cmd.op) {
		case MUTATION_OP.CREATE_EL: {
			ensureBatchScratch(pos + 5, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.nodeId);
			return writeBatchStr(pos + 5, cmd.tagName);
		}
		case MUTATION_OP.CREATE_TEXT:
		case MUTATION_OP.SET_TEXT: {
			ensureBatchScratch(pos + 5, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.nodeId);
			return writeBatchStr(pos + 5, cmd.text);
		}
		case MUTATION_OP.SET_ATTR:
		case MUTATION_OP.SET_STYLE: {
			ensureBatchScratch(pos + 5, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.nodeId);
			const next = writeBatchStr(pos + 5, cmd.name);
			return writeBatchStr(next, cmd.value);
		}
		case MUTATION_OP.REMOVE_ATTR: {
			ensureBatchScratch(pos + 5, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.nodeId);
			return writeBatchStr(pos + 5, cmd.name);
		}
		case MUTATION_OP.APPEND:
		case MUTATION_OP.REMOVE: {
			ensureBatchScratch(pos + 9, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.parentId);
			writeU32LE(batchScratch, pos + 5, cmd.childId);
			return pos + 9;
		}
		case MUTATION_OP.INSERT_BEFORE: {
			ensureBatchScratch(pos + 13, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.parentId);
			writeU32LE(batchScratch, pos + 5, cmd.childId);
			writeU32LE(batchScratch, pos + 9, cmd.refId);
			return pos + 13;
		}
		case MUTATION_OP.SET_SHEET: {
			ensureBatchScratch(pos + 5, pos);
			batchScratch[pos] = cmd.op;
			writeU32LE(batchScratch, pos + 1, cmd.sheetId);
			return writeBatchStr(pos + 5, cmd.cssText);
		}
	}
}

export function encodeMutationCommand(cmd: MutationCommand): Uint8Array {
	switch (cmd.op) {
		case MUTATION_OP.CREATE_EL: {
			const tag = encodeUtf8IntoScratch(cmd.tagName, shortAsciiScratchA);
			const buf = new Uint8Array(9 + tag.length);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.nodeId);
			writeU32LE(buf, 5, tag.length);
			buf.set(tag, 9);
			return buf;
		}
		case MUTATION_OP.CREATE_TEXT:
		case MUTATION_OP.SET_TEXT: {
			const text = encodeUtf8IntoScratch(cmd.text, shortAsciiScratchA);
			const buf = new Uint8Array(9 + text.length);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.nodeId);
			writeU32LE(buf, 5, text.length);
			buf.set(text, 9);
			return buf;
		}
		case MUTATION_OP.SET_ATTR:
		case MUTATION_OP.SET_STYLE: {
			const name = encodeUtf8IntoScratch(cmd.name, shortAsciiScratchA);
			const nameLen = name.length;
			const nameInBatch = name.buffer === batchScratch.buffer;
			const val = encodeUtf8IntoScratch(cmd.value, shortAsciiScratchB);
			const valInBatch = val.buffer === batchScratch.buffer;
			const bothInBatch = nameInBatch && valInBatch;
			const safeName = bothInBatch
				? encodeUtf8IntoScratch(cmd.name, shortAsciiScratchA).slice()
				: name;
			const safeVal = bothInBatch
				? encodeUtf8IntoScratch(cmd.value, shortAsciiScratchB)
				: val;
			const buf = new Uint8Array(13 + safeName.length + safeVal.length);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.nodeId);
			writeU32LE(buf, 5, bothInBatch ? safeName.length : nameLen);
			buf.set(safeName, 9);
			const valOff = 9 + (bothInBatch ? safeName.length : nameLen);
			writeU32LE(buf, valOff, safeVal.length);
			buf.set(safeVal, valOff + 4);
			return buf;
		}
		case MUTATION_OP.REMOVE_ATTR: {
			const name = encodeUtf8IntoScratch(cmd.name, shortAsciiScratchA);
			const buf = new Uint8Array(9 + name.length);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.nodeId);
			writeU32LE(buf, 5, name.length);
			buf.set(name, 9);
			return buf;
		}
		case MUTATION_OP.APPEND:
		case MUTATION_OP.REMOVE: {
			const buf = new Uint8Array(9);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.parentId);
			writeU32LE(buf, 5, cmd.childId);
			return buf;
		}
		case MUTATION_OP.INSERT_BEFORE: {
			const buf = new Uint8Array(13);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.parentId);
			writeU32LE(buf, 5, cmd.childId);
			writeU32LE(buf, 9, cmd.refId);
			return buf;
		}
		case MUTATION_OP.SET_SHEET: {
			const css = encodeUtf8IntoScratch(cmd.cssText, shortAsciiScratchA);
			const buf = new Uint8Array(9 + css.length);
			buf[0] = cmd.op;
			writeU32LE(buf, 1, cmd.sheetId);
			writeU32LE(buf, 5, css.length);
			buf.set(css, 9);
			return buf;
		}
	}
}

function assertPayloadBounds(
	byteLength: number,
	offset: number,
	size: number,
): void {
	if (
		size < 0 ||
		offset < 0 ||
		size > byteLength ||
		offset > byteLength - size
	) {
		throw new RangeError('Truncated or out-of-bounds mutation payload');
	}
}

function decodeMutationAt(
	payload: Uint8Array,
	base: number,
	total: number,
): MutationCommand {
	if (total < 1) {
		throw new RangeError('Empty mutation payload');
	}
	const op = payload[base];
	switch (op) {
		case MUTATION_OP.CREATE_EL: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const len = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, len);
			const tagName = decodeUtf8Slice(payload, base + 9, len);
			return { op, nodeId, tagName };
		}
		case MUTATION_OP.CREATE_TEXT: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const len = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, len);
			const text = decodeUtf8Slice(payload, base + 9, len);
			return { op, nodeId, text };
		}
		case MUTATION_OP.SET_TEXT: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const len = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, len);
			const text = decodeUtf8Slice(payload, base + 9, len);
			return { op, nodeId, text };
		}
		case MUTATION_OP.SET_ATTR: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const nameLen = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, nameLen);
			const name = decodeUtf8Slice(payload, base + 9, nameLen);
			const valOff = 9 + nameLen;
			assertPayloadBounds(total, valOff, 4);
			const valLen = readU32LE(payload, base + valOff);
			assertPayloadBounds(total, valOff + 4, valLen);
			const value = decodeUtf8Slice(payload, base + valOff + 4, valLen);
			return { op, nodeId, name, value };
		}
		case MUTATION_OP.SET_STYLE: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const nameLen = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, nameLen);
			const name = decodeUtf8Slice(payload, base + 9, nameLen);
			const valOff = 9 + nameLen;
			assertPayloadBounds(total, valOff, 4);
			const valLen = readU32LE(payload, base + valOff);
			assertPayloadBounds(total, valOff + 4, valLen);
			const value = decodeUtf8Slice(payload, base + valOff + 4, valLen);
			return { op, nodeId, name, value };
		}
		case MUTATION_OP.REMOVE_ATTR: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = readU32LE(payload, base + 1);
			const len = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, len);
			const name = decodeUtf8Slice(payload, base + 9, len);
			return { op, nodeId, name };
		}
		case MUTATION_OP.APPEND: {
			assertPayloadBounds(total, 0, 9);
			const parentId = readU32LE(payload, base + 1);
			const childId = readU32LE(payload, base + 5);
			return { op, parentId, childId };
		}
		case MUTATION_OP.REMOVE: {
			assertPayloadBounds(total, 0, 9);
			const parentId = readU32LE(payload, base + 1);
			const childId = readU32LE(payload, base + 5);
			return { op, parentId, childId };
		}
		case MUTATION_OP.INSERT_BEFORE: {
			assertPayloadBounds(total, 0, 13);
			const parentId = readU32LE(payload, base + 1);
			const childId = readU32LE(payload, base + 5);
			const refId = readU32LE(payload, base + 9);
			return { op, parentId, childId, refId };
		}
		case MUTATION_OP.SET_SHEET: {
			assertPayloadBounds(total, 0, 9);
			const sheetId = readU32LE(payload, base + 1);
			const len = readU32LE(payload, base + 5);
			assertPayloadBounds(total, 9, len);
			const cssText = decodeUtf8Slice(payload, base + 9, len);
			return { op, sheetId, cssText };
		}
		default:
			throw new RangeError(`Unknown mutation opcode: ${op}`);
	}
}

export function decodeMutationCommand(payload: Uint8Array): MutationCommand {
	return decodeMutationAt(payload, 0, payload.byteLength);
}

function encodeMutationBatchIntoBuffer(
	commands: readonly MutationCommand[],
	prefixBytes: number,
): Uint8Array {
	const coalesced = coalesceMutationBatch(commands);
	const count = coalesced.length;
	try {
		let pos = 0;
		for (let i = 0; i < count; i++) {
			const lenPos = pos;
			const cmdStart = pos + 4;
			pos = writeBatchCommand(cmdStart, coalesced[i]);
			writeU32LE(batchScratch, lenPos, pos - cmdStart);
		}
		const out = new Uint8Array(prefixBytes + 4 + pos);
		writeU32LE(out, prefixBytes, count);
		if (pos > 0) {
			out.set(batchScratch.subarray(0, pos), prefixBytes + 4);
		}
		return out;
	} finally {
		shrinkBatchScratch();
	}
}

export function encodeMutationBatch(
	commands: readonly MutationCommand[],
): ArrayBuffer {
	return encodeMutationBatchIntoBuffer(commands, 0).buffer as ArrayBuffer;
}

export function decodeMutationBatch(
	buffer: ArrayBuffer | Uint8Array,
): MutationCommand[] {
	const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
	const totalBytes = u8.byteLength;
	if (totalBytes < 4) return [];
	const count = readU32LE(u8, 0);
	const out: MutationCommand[] = [];
	let offset = 4;
	for (let i = 0; i < count && offset + 4 <= totalBytes; i++) {
		const len = readU32LE(u8, offset);
		offset += 4;
		if (len > totalBytes - offset) break;
		out.push(decodeMutationAt(u8, offset, len));
		offset += len;
	}
	return out;
}

export interface MutationRingOptions {
	capacityBytes?: number;
	useSharedArrayBuffer?: boolean;
	sharedBuffer?: SharedArrayBuffer;
}

function canUseSharedArrayBuffer(requested?: boolean): boolean {
	if (requested === false) return false;
	if (
		typeof SharedArrayBuffer === 'undefined' ||
		typeof Atomics === 'undefined'
	) {
		return false;
	}
	if (requested === true) return true;
	return Boolean(
		(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated,
	);
}

export class MutationRing {
	readonly mode: 'sab' | 'transfer';
	readonly sharedBuffer: SharedArrayBuffer | null;

	private readonly header: Int32Array | null;
	private readonly ring: Uint8Array | null;
	private readonly capacity: number;
	private fallbackCommands: MutationCommand[] = [];
	private fallbackBytes = 0;

	constructor(options: MutationRingOptions | null = {}) {
		const opts = options ?? {};
		if (opts.sharedBuffer) {
			if (opts.sharedBuffer.byteLength <= HEADER_BYTES) {
				throw new RangeError('SharedArrayBuffer too small for MutationRing');
			}
			this.mode = 'sab';
			this.sharedBuffer = opts.sharedBuffer;
			this.header = new Int32Array(this.sharedBuffer, 0, HEADER_INTS);
			this.ring = new Uint8Array(this.sharedBuffer, HEADER_BYTES);
			const maxCap = this.ring.byteLength;
			const existingCap = Atomics.load(this.header, IDX_CAPACITY);
			this.capacity =
				existingCap > 0 && existingCap <= maxCap ? existingCap : maxCap;
			if (existingCap !== this.capacity) {
				Atomics.store(this.header, IDX_CAPACITY, this.capacity);
			}
			const r = Atomics.load(this.header, IDX_READ);
			const w = Atomics.load(this.header, IDX_WRITE);
			if (r < 0 || r >= this.capacity || w < 0 || w >= this.capacity) {
				Atomics.store(this.header, IDX_READ, 0);
				Atomics.store(this.header, IDX_WRITE, 0);
			}
			return;
		}

		const rawCap = opts.capacityBytes ?? 64 * 1024;
		const cap = Number.isFinite(rawCap)
			? Math.max(1024, Math.floor(rawCap))
			: 64 * 1024;
		if (canUseSharedArrayBuffer(opts.useSharedArrayBuffer)) {
			this.mode = 'sab';
			this.capacity = cap;
			this.sharedBuffer = new SharedArrayBuffer(HEADER_BYTES + cap);
			this.header = new Int32Array(this.sharedBuffer, 0, HEADER_INTS);
			this.ring = new Uint8Array(this.sharedBuffer, HEADER_BYTES);
			Atomics.store(this.header, IDX_WRITE, 0);
			Atomics.store(this.header, IDX_READ, 0);
			Atomics.store(this.header, IDX_CAPACITY, cap);
			Atomics.store(this.header, IDX_DROPPED, 0);
		} else {
			this.mode = 'transfer';
			this.capacity = cap;
			this.sharedBuffer = null;
			this.header = null;
			this.ring = null;
		}
	}

	get droppedCount(): number {
		if (this.header) return Atomics.load(this.header, IDX_DROPPED);
		return 0;
	}

	get pendingBytes(): number {
		if (this.mode === 'transfer') return this.fallbackBytes;
		const write = Atomics.load(this.header!, IDX_WRITE);
		const read = Atomics.load(this.header!, IDX_READ);
		return (write - read + this.capacity) % this.capacity;
	}

	push(cmd: MutationCommand): boolean {
		if (
			(cmd.op === MUTATION_OP.SET_ATTR || cmd.op === MUTATION_OP.REMOVE_ATTR) &&
			isBlankAttrName(cmd.name)
		) {
			return true;
		}
		if (this.mode === 'transfer') {
			this.fallbackCommands.push(cmd);
			this.fallbackBytes += 4 + estimateCommandPayloadBytes(cmd);
			return true;
		}

		const header = this.header!;
		const ring = this.ring!;
		const cap = this.capacity;
		try {
			const payloadLen = writeBatchCommand(0, cmd);
			const frameSize = 4 + payloadLen;

			// Keep 1 byte free to distinguish full from empty in the SPSC ring.
			if (frameSize >= cap - 1) {
				Atomics.add(header, IDX_DROPPED, 1);
				return false;
			}

			const write = Atomics.load(header, IDX_WRITE);
			const read = Atomics.load(header, IDX_READ);
			const used = (write - read + cap) % cap;
			const free = cap - 1 - used;

			if (frameSize > free) {
				Atomics.add(header, IDX_DROPPED, 1);
				return false;
			}

			let pos = write;
			if (pos + frameSize <= cap) {
				ring[pos] = payloadLen & 0xff;
				ring[pos + 1] = (payloadLen >>> 8) & 0xff;
				ring[pos + 2] = (payloadLen >>> 16) & 0xff;
				ring[pos + 3] = (payloadLen >>> 24) & 0xff;
				ring.set(batchScratch.subarray(0, payloadLen), pos + 4);
				pos += frameSize;
				if (pos === cap) pos = 0;
			} else {
				ring[pos] = payloadLen & 0xff;
				pos = (pos + 1) % cap;
				ring[pos] = (payloadLen >>> 8) & 0xff;
				pos = (pos + 1) % cap;
				ring[pos] = (payloadLen >>> 16) & 0xff;
				pos = (pos + 1) % cap;
				ring[pos] = (payloadLen >>> 24) & 0xff;
				pos = (pos + 1) % cap;

				const tailSpace = cap - pos;
				if (payloadLen <= tailSpace) {
					ring.set(batchScratch.subarray(0, payloadLen), pos);
					pos = (pos + payloadLen) % cap;
				} else {
					ring.set(batchScratch.subarray(0, tailSpace), pos);
					ring.set(batchScratch.subarray(tailSpace, payloadLen), 0);
					pos = payloadLen - tailSpace;
				}
			}

			Atomics.store(header, IDX_WRITE, pos);
			Atomics.notify(header, IDX_WRITE, 1);
			return true;
		} finally {
			shrinkBatchScratch();
		}
	}

	drain(): MutationCommand[] {
		if (this.mode === 'transfer') {
			if (this.fallbackCommands.length === 0) return [];
			const cmds = this.fallbackCommands;
			this.fallbackCommands = [];
			this.fallbackBytes = 0;
			return coalesceMutationBatch(cmds);
		}

		const header = this.header!;
		const ring = this.ring!;
		const cap = this.capacity;
		let read = Atomics.load(header, IDX_READ);
		const write = Atomics.load(header, IDX_WRITE);
		if (read < 0 || read >= cap || write < 0 || write >= cap) {
			Atomics.store(header, IDX_READ, 0);
			Atomics.store(header, IDX_WRITE, 0);
			return [];
		}
		const out: MutationCommand[] = [];

		try {
			while (read !== write) {
				const avail = (write - read + cap) % cap;
				if (avail < 4) {
					read = write;
					break;
				}
				let payloadLen: number;
				if (read + 4 <= cap) {
					payloadLen =
						(ring[read] |
							(ring[read + 1] << 8) |
							(ring[read + 2] << 16) |
							(ring[read + 3] << 24)) >>>
						0;
					read += 4;
					if (read === cap) read = 0;
				} else {
					const b0 = ring[read];
					read = read + 1 === cap ? 0 : read + 1;
					const b1 = ring[read];
					read = read + 1 === cap ? 0 : read + 1;
					const b2 = ring[read];
					read = read + 1 === cap ? 0 : read + 1;
					const b3 = ring[read];
					read = read + 1 === cap ? 0 : read + 1;
					payloadLen = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
				}
				if (payloadLen === 0 || payloadLen > avail - 4) {
					read = write;
					break;
				}
				const tailSpace = cap - read;
				if (payloadLen <= tailSpace) {
					const payloadOffset = read;
					read += payloadLen;
					if (read === cap) read = 0;
					out.push(decodeMutationAt(ring, payloadOffset, payloadLen));
				} else {
					ensureSabDrainScratch(payloadLen);
					sabDrainScratch.set(ring.subarray(read, cap), 0);
					sabDrainScratch.set(
						ring.subarray(0, payloadLen - tailSpace),
						tailSpace,
					);
					read = payloadLen - tailSpace;
					out.push(decodeMutationAt(sabDrainScratch, 0, payloadLen));
				}
			}
		} finally {
			Atomics.store(header, IDX_READ, read);
			shrinkSabDrainScratch();
		}
		return coalesceMutationBatch(out);
	}

	/**
	 * Packs pending mutations into a transferable ArrayBuffer suitable for
	 * `postMessage(buf, [buf])`. Works in both fallback and SAB modes.
	 */
	flushTransferable(): ArrayBuffer | null {
		if (this.mode === 'transfer') {
			if (this.fallbackCommands.length === 0) return null;
			const cmds = this.fallbackCommands;
			this.fallbackCommands = [];
			this.fallbackBytes = 0;
			return encodeMutationBatch(cmds);
		}
		const cmds = this.drain();
		if (cmds.length === 0) return null;
		return encodeMutationBatch(cmds);
	}

	/**
	 * Packs pending mutations directly after `prefixBytes` reserved header bytes
	 * so WireProtocol can write its 12-byte frame header in-place without a
	 * second full-batch copy when uncompressed.
	 */
	flushTransferablePrefixed(prefixBytes: number): Uint8Array | null {
		let cmds: MutationCommand[];
		if (this.mode === 'transfer') {
			if (this.fallbackCommands.length === 0) return null;
			cmds = this.fallbackCommands;
			this.fallbackCommands = [];
			this.fallbackBytes = 0;
		} else {
			cmds = this.drain();
			if (cmds.length === 0) return null;
		}
		const buf = encodeMutationBatchIntoBuffer(cmds, prefixBytes);
		return prefixBytes > 0 ? buf.subarray(prefixBytes) : buf;
	}
}

export interface NodeGeometry {
	x: number;
	y: number;
	width: number;
	height: number;
	scrollTop: number;
	scrollLeft: number;
}

const GEOM_FLOATS_PER_NODE = 6;
const GEOM_BYTES_PER_NODE = GEOM_FLOATS_PER_NODE * 8;
const DEFAULT_MAX_GEOMETRY_NODES = 16384;
const DEFAULT_MAX_OVERFLOW_GEOMETRY_ENTRIES = 16384;

export interface LayoutGeometryCacheOptions {
	maxNodes?: number;
	maxOverflowEntries?: number;
	useSharedArrayBuffer?: boolean;
	buffer?: ArrayBuffer | SharedArrayBuffer;
}

export class LayoutGeometryCache {
	readonly maxNodes: number;
	readonly maxOverflowEntries: number;
	readonly buffer: ArrayBuffer | SharedArrayBuffer;
	readonly isShared: boolean;

	// Per-node Int32 seqlock (0 = absent, odd = write in progress, even > 0 = published)
	private readonly seq: Int32Array;
	private readonly floats: Float64Array;
	// Bounded overflow map for nodeIds >= maxNodes (large SPAs / small custom maxNodes)
	private readonly overflow = new Map<number, NodeGeometry>();

	constructor(options: LayoutGeometryCacheOptions | null = {}) {
		const opts = options ?? {};
		const rawMaxOverflow =
			opts.maxOverflowEntries ?? DEFAULT_MAX_OVERFLOW_GEOMETRY_ENTRIES;
		this.maxOverflowEntries = Number.isFinite(rawMaxOverflow)
			? Math.max(0, Math.trunc(rawMaxOverflow))
			: DEFAULT_MAX_OVERFLOW_GEOMETRY_ENTRIES;
		if (opts.buffer) {
			this.buffer = opts.buffer;
			this.isShared =
				typeof SharedArrayBuffer !== 'undefined' &&
				opts.buffer instanceof SharedArrayBuffer;
			// Layout: [floats (maxNodes * 48 bytes)][Int32 seqlocks (maxNodes * 4 bytes)]
			const maxNodes = Math.floor(
				opts.buffer.byteLength / (GEOM_BYTES_PER_NODE + 4),
			);
			this.maxNodes = maxNodes;
			this.floats = new Float64Array(
				this.buffer,
				0,
				maxNodes * GEOM_FLOATS_PER_NODE,
			);
			this.seq = new Int32Array(
				this.buffer,
				maxNodes * GEOM_BYTES_PER_NODE,
				maxNodes,
			);
			return;
		}

		const rawMaxNodes = opts.maxNodes ?? DEFAULT_MAX_GEOMETRY_NODES;
		const maxNodes = Number.isFinite(rawMaxNodes)
			? Math.max(64, Math.floor(rawMaxNodes))
			: DEFAULT_MAX_GEOMETRY_NODES;
		this.maxNodes = maxNodes;
		const totalBytes = maxNodes * (GEOM_BYTES_PER_NODE + 4);
		if (canUseSharedArrayBuffer(opts.useSharedArrayBuffer)) {
			this.buffer = new SharedArrayBuffer(totalBytes);
			this.isShared = true;
		} else {
			this.buffer = new ArrayBuffer(totalBytes);
			this.isShared = false;
		}
		this.floats = new Float64Array(
			this.buffer,
			0,
			maxNodes * GEOM_FLOATS_PER_NODE,
		);
		this.seq = new Int32Array(
			this.buffer,
			maxNodes * GEOM_BYTES_PER_NODE,
			maxNodes,
		);
	}

	writeGeometry(nodeId: number, geom: NodeGeometry): boolean {
		if (!Number.isFinite(nodeId) || nodeId < 0) return false;
		const id = Math.trunc(nodeId);
		if (id !== nodeId) return false;
		if (id >= this.maxNodes) {
			if (this.maxOverflowEntries <= 0) return false;
			if (
				!this.overflow.has(id) &&
				this.overflow.size >= this.maxOverflowEntries
			) {
				let drop = Math.max(1, this.maxOverflowEntries >> 3);
				for (const oldest of this.overflow.keys()) {
					this.overflow.delete(oldest);
					if (--drop === 0) break;
				}
			}
			this.overflow.set(id, {
				x: geom.x,
				y: geom.y,
				width: geom.width,
				height: geom.height,
				scrollTop: geom.scrollTop,
				scrollLeft: geom.scrollLeft,
			});
			return true;
		}
		const base = id * GEOM_FLOATS_PER_NODE;
		if (this.isShared) {
			const prev = Atomics.load(this.seq, id);
			const nextOdd = ((prev & ~1) + 1) | 0;
			Atomics.store(this.seq, id, nextOdd);
			this.floats[base] = geom.x;
			this.floats[base + 1] = geom.y;
			this.floats[base + 2] = geom.width;
			this.floats[base + 3] = geom.height;
			this.floats[base + 4] = geom.scrollTop;
			this.floats[base + 5] = geom.scrollLeft;
			Atomics.store(this.seq, id, (nextOdd + 1) | 0);
		} else {
			this.floats[base] = geom.x;
			this.floats[base + 1] = geom.y;
			this.floats[base + 2] = geom.width;
			this.floats[base + 3] = geom.height;
			this.floats[base + 4] = geom.scrollTop;
			this.floats[base + 5] = geom.scrollLeft;
			this.seq[id] = 2;
		}
		return true;
	}

	readGeometry(nodeId: number): NodeGeometry | null {
		if (!Number.isFinite(nodeId) || nodeId < 0) return null;
		const id = Math.trunc(nodeId);
		if (id !== nodeId) return null;
		if (id >= this.maxNodes) {
			const hit = this.overflow.get(id);
			return hit ? { ...hit } : null;
		}
		const base = id * GEOM_FLOATS_PER_NODE;
		if (this.isShared) {
			for (let attempt = 0; attempt < 8; attempt++) {
				const s1 = Atomics.load(this.seq, id);
				if (s1 === 0) return null;
				if ((s1 & 1) !== 0) continue;
				const x = this.floats[base];
				const y = this.floats[base + 1];
				const width = this.floats[base + 2];
				const height = this.floats[base + 3];
				const scrollTop = this.floats[base + 4];
				const scrollLeft = this.floats[base + 5];
				const s2 = Atomics.load(this.seq, id);
				if (s1 === s2) {
					return { x, y, width, height, scrollTop, scrollLeft };
				}
			}
			return null;
		}
		if (this.seq[id] === 0) return null;
		return {
			x: this.floats[base],
			y: this.floats[base + 1],
			width: this.floats[base + 2],
			height: this.floats[base + 3],
			scrollTop: this.floats[base + 4],
			scrollLeft: this.floats[base + 5],
		};
	}

	clearGeometry(nodeId: number): void {
		if (!Number.isFinite(nodeId) || nodeId < 0) return;
		const id = Math.trunc(nodeId);
		if (id !== nodeId) return;
		if (id < this.maxNodes) {
			if (this.isShared) {
				Atomics.store(this.seq, id, 0);
			} else {
				this.seq[id] = 0;
			}
		} else {
			this.overflow.delete(id);
		}
	}

	clearOverflow(): void {
		this.overflow.clear();
	}

	clearAll(): void {
		if (this.isShared) {
			for (let i = 0; i < this.maxNodes; i++) {
				Atomics.store(this.seq, i, 0);
			}
		} else {
			this.seq.fill(0);
		}
		this.overflow.clear();
	}
}
