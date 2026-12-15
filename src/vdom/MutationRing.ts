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

let sharedEncoder: TextEncoder | null = null;
let sharedDecoder: TextDecoder | null = null;

function encodeUtf8(str: string): Uint8Array {
	if (!sharedEncoder) sharedEncoder = new TextEncoder();
	return sharedEncoder.encode(str);
}

function decodeUtf8(bytes: Uint8Array): string {
	if (!sharedDecoder) sharedDecoder = new TextDecoder();
	return sharedDecoder.decode(bytes);
}

export function encodeMutationCommand(cmd: MutationCommand): Uint8Array {
	switch (cmd.op) {
		case MUTATION_OP.CREATE_EL: {
			const tag = encodeUtf8(cmd.tagName);
			const buf = new Uint8Array(1 + 4 + 4 + tag.length);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.nodeId, true);
			view.setUint32(5, tag.length, true);
			buf.set(tag, 9);
			return buf;
		}
		case MUTATION_OP.CREATE_TEXT:
		case MUTATION_OP.SET_TEXT: {
			const text = encodeUtf8(cmd.text);
			const buf = new Uint8Array(1 + 4 + 4 + text.length);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.nodeId, true);
			view.setUint32(5, text.length, true);
			buf.set(text, 9);
			return buf;
		}
		case MUTATION_OP.SET_ATTR:
		case MUTATION_OP.SET_STYLE: {
			const name = encodeUtf8(cmd.name);
			const val = encodeUtf8(cmd.value);
			const buf = new Uint8Array(1 + 4 + 4 + name.length + 4 + val.length);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.nodeId, true);
			view.setUint32(5, name.length, true);
			buf.set(name, 9);
			const valOff = 9 + name.length;
			view.setUint32(valOff, val.length, true);
			buf.set(val, valOff + 4);
			return buf;
		}
		case MUTATION_OP.REMOVE_ATTR: {
			const name = encodeUtf8(cmd.name);
			const buf = new Uint8Array(1 + 4 + 4 + name.length);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.nodeId, true);
			view.setUint32(5, name.length, true);
			buf.set(name, 9);
			return buf;
		}
		case MUTATION_OP.APPEND:
		case MUTATION_OP.REMOVE: {
			const buf = new Uint8Array(1 + 4 + 4);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.parentId, true);
			view.setUint32(5, cmd.childId, true);
			return buf;
		}
		case MUTATION_OP.INSERT_BEFORE: {
			const buf = new Uint8Array(1 + 4 + 4 + 4);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.parentId, true);
			view.setUint32(5, cmd.childId, true);
			view.setUint32(9, cmd.refId, true);
			return buf;
		}
		case MUTATION_OP.SET_SHEET: {
			const css = encodeUtf8(cmd.cssText);
			const buf = new Uint8Array(1 + 4 + 4 + css.length);
			const view = new DataView(buf.buffer);
			buf[0] = cmd.op;
			view.setUint32(1, cmd.sheetId, true);
			view.setUint32(5, css.length, true);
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

export function decodeMutationCommand(payload: Uint8Array): MutationCommand {
	const total = payload.byteLength;
	if (total < 1) {
		throw new RangeError('Empty mutation payload');
	}
	const view = new DataView(payload.buffer, payload.byteOffset, total);
	const op = payload[0];
	switch (op) {
		case MUTATION_OP.CREATE_EL: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const len = view.getUint32(5, true);
			assertPayloadBounds(total, 9, len);
			const tagName = decodeUtf8(payload.subarray(9, 9 + len));
			return { op, nodeId, tagName };
		}
		case MUTATION_OP.CREATE_TEXT: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const len = view.getUint32(5, true);
			assertPayloadBounds(total, 9, len);
			const text = decodeUtf8(payload.subarray(9, 9 + len));
			return { op, nodeId, text };
		}
		case MUTATION_OP.SET_TEXT: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const len = view.getUint32(5, true);
			assertPayloadBounds(total, 9, len);
			const text = decodeUtf8(payload.subarray(9, 9 + len));
			return { op, nodeId, text };
		}
		case MUTATION_OP.SET_ATTR: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const nameLen = view.getUint32(5, true);
			assertPayloadBounds(total, 9, nameLen);
			const name = decodeUtf8(payload.subarray(9, 9 + nameLen));
			const valOff = 9 + nameLen;
			assertPayloadBounds(total, valOff, 4);
			const valLen = view.getUint32(valOff, true);
			assertPayloadBounds(total, valOff + 4, valLen);
			const value = decodeUtf8(
				payload.subarray(valOff + 4, valOff + 4 + valLen),
			);
			return { op, nodeId, name, value };
		}
		case MUTATION_OP.SET_STYLE: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const nameLen = view.getUint32(5, true);
			assertPayloadBounds(total, 9, nameLen);
			const name = decodeUtf8(payload.subarray(9, 9 + nameLen));
			const valOff = 9 + nameLen;
			assertPayloadBounds(total, valOff, 4);
			const valLen = view.getUint32(valOff, true);
			assertPayloadBounds(total, valOff + 4, valLen);
			const value = decodeUtf8(
				payload.subarray(valOff + 4, valOff + 4 + valLen),
			);
			return { op, nodeId, name, value };
		}
		case MUTATION_OP.REMOVE_ATTR: {
			assertPayloadBounds(total, 0, 9);
			const nodeId = view.getUint32(1, true);
			const len = view.getUint32(5, true);
			assertPayloadBounds(total, 9, len);
			const name = decodeUtf8(payload.subarray(9, 9 + len));
			return { op, nodeId, name };
		}
		case MUTATION_OP.APPEND: {
			assertPayloadBounds(total, 0, 9);
			const parentId = view.getUint32(1, true);
			const childId = view.getUint32(5, true);
			return { op, parentId, childId };
		}
		case MUTATION_OP.REMOVE: {
			assertPayloadBounds(total, 0, 9);
			const parentId = view.getUint32(1, true);
			const childId = view.getUint32(5, true);
			return { op, parentId, childId };
		}
		case MUTATION_OP.INSERT_BEFORE: {
			assertPayloadBounds(total, 0, 13);
			const parentId = view.getUint32(1, true);
			const childId = view.getUint32(5, true);
			const refId = view.getUint32(9, true);
			return { op, parentId, childId, refId };
		}
		case MUTATION_OP.SET_SHEET: {
			assertPayloadBounds(total, 0, 9);
			const sheetId = view.getUint32(1, true);
			const len = view.getUint32(5, true);
			assertPayloadBounds(total, 9, len);
			const cssText = decodeUtf8(payload.subarray(9, 9 + len));
			return { op, sheetId, cssText };
		}
		default:
			throw new RangeError(`Unknown mutation opcode: ${op}`);
	}
}

export function encodeMutationBatch(commands: MutationCommand[]): ArrayBuffer {
	const encoded: Uint8Array[] = [];
	let totalBytes = 4; // u32 command count header
	for (const cmd of commands) {
		const bytes = encodeMutationCommand(cmd);
		encoded.push(bytes);
		totalBytes += 4 + bytes.length;
	}
	const out = new ArrayBuffer(totalBytes);
	const u8 = new Uint8Array(out);
	const view = new DataView(out);
	view.setUint32(0, encoded.length, true);
	let offset = 4;
	for (const bytes of encoded) {
		view.setUint32(offset, bytes.length, true);
		offset += 4;
		u8.set(bytes, offset);
		offset += bytes.length;
	}
	return out;
}

export function decodeMutationBatch(buffer: ArrayBuffer): MutationCommand[] {
	if (buffer.byteLength < 4) return [];
	const u8 = new Uint8Array(buffer);
	const view = new DataView(buffer);
	const count = view.getUint32(0, true);
	const out: MutationCommand[] = [];
	let offset = 4;
	for (let i = 0; i < count && offset + 4 <= u8.length; i++) {
		const len = view.getUint32(offset, true);
		offset += 4;
		if (offset + len > u8.length) break;
		out.push(decodeMutationCommand(u8.subarray(offset, offset + len)));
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
	private fallbackQueue: Uint8Array[] = [];
	private fallbackBytes = 0;

	constructor(options: MutationRingOptions = {}) {
		if (options.sharedBuffer) {
			if (options.sharedBuffer.byteLength <= HEADER_BYTES) {
				throw new RangeError('SharedArrayBuffer too small for MutationRing');
			}
			this.mode = 'sab';
			this.sharedBuffer = options.sharedBuffer;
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

		const cap = Math.max(1024, options.capacityBytes ?? 64 * 1024);
		if (canUseSharedArrayBuffer(options.useSharedArrayBuffer)) {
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
		const payload = encodeMutationCommand(cmd);
		if (this.mode === 'transfer') {
			this.fallbackQueue.push(payload);
			this.fallbackBytes += 4 + payload.length;
			return true;
		}

		const header = this.header!;
		const ring = this.ring!;
		const cap = this.capacity;
		const frameSize = 4 + payload.length;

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

		const lenBuf = new Uint8Array(4);
		new DataView(lenBuf.buffer).setUint32(0, payload.length, true);

		let pos = write;
		for (let i = 0; i < 4; i++) {
			ring[pos] = lenBuf[i];
			pos = (pos + 1) % cap;
		}
		const tailSpace = cap - pos;
		if (payload.length <= tailSpace) {
			ring.set(payload, pos);
			pos = (pos + payload.length) % cap;
		} else {
			ring.set(payload.subarray(0, tailSpace), pos);
			ring.set(payload.subarray(tailSpace), 0);
			pos = payload.length - tailSpace;
		}

		Atomics.store(header, IDX_WRITE, pos);
		Atomics.notify(header, IDX_WRITE, 1);
		return true;
	}

	drain(): MutationCommand[] {
		if (this.mode === 'transfer') {
			const cmds = this.fallbackQueue.map((p) => decodeMutationCommand(p));
			this.fallbackQueue = [];
			this.fallbackBytes = 0;
			return cmds;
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
		const lenBuf = new Uint8Array(4);
		const lenView = new DataView(lenBuf.buffer);

		try {
			while (read !== write) {
				const avail = (write - read + cap) % cap;
				if (avail < 4) {
					read = write;
					break;
				}
				for (let i = 0; i < 4; i++) {
					lenBuf[i] = ring[read];
					read = (read + 1) % cap;
				}
				const payloadLen = lenView.getUint32(0, true);
				if (payloadLen === 0 || payloadLen > avail - 4) {
					read = write;
					break;
				}
				const payload = new Uint8Array(payloadLen);
				const tailSpace = cap - read;
				if (payloadLen <= tailSpace) {
					payload.set(ring.subarray(read, read + payloadLen), 0);
					read = (read + payloadLen) % cap;
				} else {
					payload.set(ring.subarray(read, cap), 0);
					payload.set(ring.subarray(0, payloadLen - tailSpace), tailSpace);
					read = payloadLen - tailSpace;
				}
				out.push(decodeMutationCommand(payload));
			}
		} finally {
			Atomics.store(header, IDX_READ, read);
		}
		return out;
	}

	/**
	 * Packs pending mutations into a transferable ArrayBuffer suitable for
	 * `postMessage(buf, [buf])`. Works in both fallback and SAB modes.
	 */
	flushTransferable(): ArrayBuffer | null {
		if (this.mode === 'transfer') {
			if (this.fallbackQueue.length === 0) return null;
			const total = 4 + this.fallbackBytes;
			const out = new ArrayBuffer(total);
			const u8 = new Uint8Array(out);
			const view = new DataView(out);
			view.setUint32(0, this.fallbackQueue.length, true);
			let offset = 4;
			for (const bytes of this.fallbackQueue) {
				view.setUint32(offset, bytes.length, true);
				offset += 4;
				u8.set(bytes, offset);
				offset += bytes.length;
			}
			this.fallbackQueue = [];
			this.fallbackBytes = 0;
			return out;
		}
		const cmds = this.drain();
		if (cmds.length === 0) return null;
		return encodeMutationBatch(cmds);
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

export interface LayoutGeometryCacheOptions {
	maxNodes?: number;
	useSharedArrayBuffer?: boolean;
	buffer?: ArrayBuffer | SharedArrayBuffer;
}

export class LayoutGeometryCache {
	readonly maxNodes: number;
	readonly buffer: ArrayBuffer | SharedArrayBuffer;
	readonly isShared: boolean;

	// Per-node Int32 seqlock (0 = absent, odd = write in progress, even > 0 = published)
	private readonly seq: Int32Array;
	private readonly floats: Float64Array;

	constructor(options: LayoutGeometryCacheOptions = {}) {
		if (options.buffer) {
			this.buffer = options.buffer;
			this.isShared =
				typeof SharedArrayBuffer !== 'undefined' &&
				options.buffer instanceof SharedArrayBuffer;
			// Layout: [floats (maxNodes * 48 bytes)][Int32 seqlocks (maxNodes * 4 bytes)]
			const maxNodes = Math.floor(
				options.buffer.byteLength / (GEOM_BYTES_PER_NODE + 4),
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

		const maxNodes = Math.max(64, options.maxNodes ?? 4096);
		this.maxNodes = maxNodes;
		const totalBytes = maxNodes * (GEOM_BYTES_PER_NODE + 4);
		if (canUseSharedArrayBuffer(options.useSharedArrayBuffer)) {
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
		if (nodeId < 0 || nodeId >= this.maxNodes) return false;
		const base = nodeId * GEOM_FLOATS_PER_NODE;
		if (this.isShared) {
			const prev = Atomics.load(this.seq, nodeId);
			const nextOdd = ((prev & ~1) + 1) | 0;
			Atomics.store(this.seq, nodeId, nextOdd);
			this.floats[base] = geom.x;
			this.floats[base + 1] = geom.y;
			this.floats[base + 2] = geom.width;
			this.floats[base + 3] = geom.height;
			this.floats[base + 4] = geom.scrollTop;
			this.floats[base + 5] = geom.scrollLeft;
			Atomics.store(this.seq, nodeId, (nextOdd + 1) | 0);
		} else {
			this.floats[base] = geom.x;
			this.floats[base + 1] = geom.y;
			this.floats[base + 2] = geom.width;
			this.floats[base + 3] = geom.height;
			this.floats[base + 4] = geom.scrollTop;
			this.floats[base + 5] = geom.scrollLeft;
			this.seq[nodeId] = 2;
		}
		return true;
	}

	readGeometry(nodeId: number): NodeGeometry | null {
		if (nodeId < 0 || nodeId >= this.maxNodes) return null;
		const base = nodeId * GEOM_FLOATS_PER_NODE;
		if (this.isShared) {
			for (let attempt = 0; attempt < 8; attempt++) {
				const s1 = Atomics.load(this.seq, nodeId);
				if (s1 === 0) return null;
				if ((s1 & 1) !== 0) continue;
				const x = this.floats[base];
				const y = this.floats[base + 1];
				const width = this.floats[base + 2];
				const height = this.floats[base + 3];
				const scrollTop = this.floats[base + 4];
				const scrollLeft = this.floats[base + 5];
				const s2 = Atomics.load(this.seq, nodeId);
				if (s1 === s2) {
					return { x, y, width, height, scrollTop, scrollLeft };
				}
			}
			return null;
		}
		if (this.seq[nodeId] === 0) return null;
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
		if (nodeId >= 0 && nodeId < this.maxNodes) {
			if (this.isShared) {
				Atomics.store(this.seq, nodeId, 0);
			} else {
				this.seq[nodeId] = 0;
			}
		}
	}
}
