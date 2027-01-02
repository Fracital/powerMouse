// Spec-faithful MDN Wave 3 Web Platform APIs for isolated StompRealm execution:
// CompressionStream / DecompressionStream, FileReader / FileList / DataTransfer,
// Clipboard / Drag / Animation / Transition / BeforeUnload / PageTransition /
// SecurityPolicyViolation events, CustomElementRegistry, Selection,
// ReportingObserver / Report, Geolocation, Notification, and Screen Wake Lock.
// Zero side effects on import and no host global mutations.

import { encodeBase64 } from '../base64';
import { crc32 as computeCrc32 } from '../crc32';
import { VirtualRange } from '../vdom/mdnDomCore';
import {
	VirtualMouseEvent,
	VirtualProgressEvent,
	type VirtualMouseEventInit,
} from '../vdom/mdnEvents';
import {
	VirtualComment,
	VirtualDocument,
	VirtualElement,
	VirtualEvent,
	VirtualEventTarget,
	VirtualNode,
	VirtualText,
	type VirtualEventInit,
	type VirtualEventListener,
} from '../vdom/VirtualDOM';
import {
	VirtualReadableStream,
	VirtualTransformStream,
	VirtualWritableStream,
	type VirtualTransformStreamDefaultController,
} from './mdnStreamsCrypto';
import {
	VirtualBlob,
	VirtualDOMException,
	VirtualFile,
	virtualStructuredClone,
	VirtualTextDecoder,
} from './mdnWebPlatform';

// ---------------------------------------------------------------------------
// Internal helpers: event handler slots, buffer coercion, microtasks
// ---------------------------------------------------------------------------

type EventHandlerFn<E extends VirtualEvent = VirtualEvent> =
	((event: E) => void) | null;

class EventHandlerSlot<E extends VirtualEvent = VirtualEvent> {
	private _handler: EventHandlerFn<E> = null;
	private _wrapped: VirtualEventListener | null = null;

	get(): EventHandlerFn<E> {
		return this._handler;
	}

	set(
		target: VirtualEventTarget,
		type: string,
		handler: EventHandlerFn<E>,
	): void {
		if (this._wrapped) {
			target.removeEventListener(type, this._wrapped);
			this._wrapped = null;
		}
		if (typeof handler === 'function') {
			this._handler = handler;
			const wrapped: VirtualEventListener = (ev: VirtualEvent) => {
				handler.call(target, ev as E);
			};
			this._wrapped = wrapped;
			target.addEventListener(type, wrapped);
		} else {
			this._handler = null;
		}
	}
}

function scheduleMicrotask(fn: () => void): void {
	if (typeof queueMicrotask === 'function') {
		queueMicrotask(fn);
	} else {
		Promise.resolve().then(fn);
	}
}

function toUint8Array(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	if (chunk instanceof ArrayBuffer) {
		return new Uint8Array(chunk);
	}
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	throw new TypeError(
		'The provided value is not of type (ArrayBuffer or ArrayBufferView).',
	);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (let i = 0; i < chunks.length; i++) {
		total += chunks[i].byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (let i = 0; i < chunks.length; i++) {
		out.set(chunks[i], offset);
		offset += chunks[i].byteLength;
	}
	return out;
}

// ---------------------------------------------------------------------------
// 1. VirtualCompressionStream & VirtualDecompressionStream
// ---------------------------------------------------------------------------

export type VirtualCompressionFormat = 'gzip' | 'deflate' | 'deflate-raw';

export interface VirtualCompressionOptions {
	/** @internal Force pure-JS RFC 1950/1951/1952 codec instead of node:zlib. */
	forceFallback?: boolean;
}

interface NodeZlibStreamLike {
	on(event: 'data', listener: (chunk: Uint8Array) => void): this;
	on(event: 'end', listener: () => void): this;
	on(event: 'error', listener: (err: Error) => void): this;
	write(chunk: Uint8Array, cb?: (err?: Error | null) => void): boolean;
	end(cb?: () => void): void;
	destroy(err?: Error): void;
}

interface NodeZlibModuleLike {
	createGzip(): NodeZlibStreamLike;
	createDeflate(): NodeZlibStreamLike;
	createDeflateRaw(): NodeZlibStreamLike;
	createGunzip(): NodeZlibStreamLike;
	createInflate(): NodeZlibStreamLike;
	createInflateRaw(): NodeZlibStreamLike;
}

function getNodeZlib(): NodeZlibModuleLike | null {
	const proc = (
		globalThis as {
			process?: { getBuiltinModule?: (id: string) => unknown };
		}
	).process;
	if (!proc || typeof proc.getBuiltinModule !== 'function') {
		return null;
	}
	try {
		const mod = proc.getBuiltinModule('node:zlib') as
			NodeZlibModuleLike | undefined;
		if (mod && typeof mod.createGzip === 'function') {
			return mod;
		}
	} catch {
		return null;
	}
	return null;
}

function validateCompressionFormat(format: string): VirtualCompressionFormat {
	const fmt = String(format);
	if (fmt === 'gzip' || fmt === 'deflate' || fmt === 'deflate-raw') {
		return fmt;
	}
	throw new TypeError(
		`Unsupported compression format: '${fmt}'. Expected 'gzip', 'deflate', or 'deflate-raw'.`,
	);
}

// Pure-JS RFC 1950 / 1951 / 1952 fallback codec (CRC-32, Adler-32, stored
// DEFLATE encoder, and full stored + fixed/dynamic Huffman DEFLATE decoder).

function computeAdler32(data: Uint8Array): number {
	let s1 = 1;
	let s2 = 0;
	const len = data.length;
	let i = 0;
	while (i < len) {
		const end = Math.min(i + 5552, len);
		const end4 = end - 3;
		for (; i < end4; i += 4) {
			const b0 = data[i];
			const b1 = data[i + 1];
			const b2 = data[i + 2];
			const b3 = data[i + 3];
			s2 += (s1 << 2) + (b0 << 2) + b1 * 3 + (b2 << 1) + b3;
			s1 += b0 + b1 + b2 + b3;
		}
		for (; i < end; i++) {
			s1 += data[i];
			s2 += s1;
		}
		s1 %= 65521;
		s2 %= 65521;
	}
	return ((s2 << 16) | s1) >>> 0;
}

function writeDeflateRawStored(
	input: Uint8Array,
	out: Uint8Array,
	outOff: number,
	blockCount: number,
): number {
	const maxBlock = 65535;
	let inOff = 0;
	for (let b = 0; b < blockCount; b++) {
		const isFinal = b === blockCount - 1 ? 1 : 0;
		const len = Math.min(maxBlock, input.length - inOff);
		const nlen = ~len & 0xffff;
		out[outOff++] = isFinal; // BFINAL=isFinal, BTYPE=00 (stored)
		out[outOff++] = len & 0xff;
		out[outOff++] = (len >>> 8) & 0xff;
		out[outOff++] = nlen & 0xff;
		out[outOff++] = (nlen >>> 8) & 0xff;
		if (len > 0) {
			out.set(input.subarray(inOff, inOff + len), outOff);
			inOff += len;
			outOff += len;
		}
	}
	return outOff;
}

function pureCompress(
	input: Uint8Array,
	format: VirtualCompressionFormat,
): Uint8Array {
	const blockCount = Math.max(1, Math.ceil(input.length / 65535));
	const rawLen = input.length + blockCount * 5;
	if (format === 'deflate-raw') {
		const out = new Uint8Array(rawLen);
		writeDeflateRawStored(input, out, 0, blockCount);
		return out;
	}
	if (format === 'deflate') {
		const out = new Uint8Array(2 + rawLen + 4);
		out[0] = 0x78;
		out[1] = 0x01;
		const tail = writeDeflateRawStored(input, out, 2, blockCount);
		const adler = computeAdler32(input);
		out[tail] = (adler >>> 24) & 0xff;
		out[tail + 1] = (adler >>> 16) & 0xff;
		out[tail + 2] = (adler >>> 8) & 0xff;
		out[tail + 3] = adler & 0xff;
		return out;
	}
	// gzip (RFC 1952)
	const out = new Uint8Array(10 + rawLen + 8);
	out[0] = 0x1f;
	out[1] = 0x8b;
	out[2] = 0x08; // CM = deflate
	out[3] = 0x00; // FLG
	// MTIME = 0, XFL = 0
	out[9] = 0xff; // OS = unknown
	const tail = writeDeflateRawStored(input, out, 10, blockCount);
	const crc = computeCrc32(input);
	const isize = input.length >>> 0;
	out[tail] = crc & 0xff;
	out[tail + 1] = (crc >>> 8) & 0xff;
	out[tail + 2] = (crc >>> 16) & 0xff;
	out[tail + 3] = (crc >>> 24) & 0xff;
	out[tail + 4] = isize & 0xff;
	out[tail + 5] = (isize >>> 8) & 0xff;
	out[tail + 6] = (isize >>> 16) & 0xff;
	out[tail + 7] = (isize >>> 24) & 0xff;
	return out;
}

interface HuffmanTree {
	counts: Int32Array;
	symbols: Int32Array;
	maxBits: number;
}

function buildHuffmanTree(lengths: Uint8Array): HuffmanTree {
	let maxBits = 0;
	for (let i = 0; i < lengths.length; i++) {
		if (lengths[i] > maxBits) maxBits = lengths[i];
	}
	const counts = new Int32Array(maxBits + 1);
	for (let i = 0; i < lengths.length; i++) {
		if (lengths[i] > 0) counts[lengths[i]]++;
	}
	const offsets = new Int32Array(maxBits + 1);
	let total = 0;
	for (let bits = 1; bits <= maxBits; bits++) {
		offsets[bits] = total;
		total += counts[bits];
	}
	const symbols = new Int32Array(total);
	for (let sym = 0; sym < lengths.length; sym++) {
		const len = lengths[sym];
		if (len > 0) {
			symbols[offsets[len]++] = sym;
		}
	}
	return { counts, symbols, maxBits };
}

class BitReader {
	private _data: Uint8Array;
	private _bytePos: number;
	private _bitBuf = 0;
	private _bitCount = 0;

	constructor(data: Uint8Array, offset = 0) {
		this._data = data;
		this._bytePos = offset;
	}

	readBits(n: number): number {
		while (this._bitCount < n) {
			if (this._bytePos >= this._data.length) {
				throw new TypeError('Unexpected end of compressed data.');
			}
			this._bitBuf |= this._data[this._bytePos++] << this._bitCount;
			this._bitCount += 8;
		}
		const val = this._bitBuf & ((1 << n) - 1);
		this._bitBuf >>>= n;
		this._bitCount -= n;
		return val;
	}

	alignToByte(): void {
		this._bitBuf = 0;
		this._bitCount = 0;
	}

	readUint16LE(): number {
		this.alignToByte();
		if (this._bytePos + 2 > this._data.length) {
			throw new TypeError('Unexpected end of compressed data.');
		}
		const lo = this._data[this._bytePos++];
		const hi = this._data[this._bytePos++];
		return lo | (hi << 8);
	}

	readBytes(count: number): Uint8Array {
		this.alignToByte();
		if (this._bytePos + count > this._data.length) {
			throw new TypeError('Unexpected end of compressed data.');
		}
		const slice = this._data.subarray(this._bytePos, this._bytePos + count);
		this._bytePos += count;
		return slice;
	}

	decodeSymbol(tree: HuffmanTree): number {
		const data = this._data;
		const dataLen = data.length;
		let bytePos = this._bytePos;
		let bitBuf = this._bitBuf;
		let bitCount = this._bitCount;
		const counts = tree.counts;
		const symbols = tree.symbols;
		const maxBits = tree.maxBits;
		let code = 0;
		let first = 0;
		let index = 0;
		for (let len = 1; len <= maxBits; len++) {
			if (bitCount === 0) {
				if (bytePos >= dataLen) {
					throw new TypeError('Unexpected end of compressed data.');
				}
				bitBuf = data[bytePos++];
				bitCount = 8;
			}
			code = (code << 1) | (bitBuf & 1);
			bitBuf >>>= 1;
			bitCount--;
			const count = counts[len];
			if (code - count < first) {
				this._bytePos = bytePos;
				this._bitBuf = bitBuf;
				this._bitCount = bitCount;
				return symbols[index + (code - first)];
			}
			index += count;
			first = (first + count) << 1;
		}
		throw new TypeError('Invalid Huffman code in compressed stream.');
	}

	get bytePosition(): number {
		return this._bytePos - Math.floor(this._bitCount / 8);
	}
}

const LENGTH_BASE = [
	3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
	83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [
	0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
	5, 5, 0,
];
const DIST_BASE = [
	1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
	1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
	0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
	11, 12, 12, 13, 13,
];
const CODE_LENGTH_ORDER = [
	16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

let fixedLitLenTreeCache: HuffmanTree | null = null;
let fixedDistTreeCache: HuffmanTree | null = null;

function getFixedTrees(): { litLen: HuffmanTree; dist: HuffmanTree } {
	if (!fixedLitLenTreeCache || !fixedDistTreeCache) {
		const litLengths = new Uint8Array(288);
		litLengths.fill(8, 0, 144);
		litLengths.fill(9, 144, 256);
		litLengths.fill(7, 256, 280);
		litLengths.fill(8, 280, 288);
		fixedLitLenTreeCache = buildHuffmanTree(litLengths);

		const distLengths = new Uint8Array(32);
		distLengths.fill(5);
		fixedDistTreeCache = buildHuffmanTree(distLengths);
	}
	return { litLen: fixedLitLenTreeCache, dist: fixedDistTreeCache };
}

function inflateRaw(
	data: Uint8Array,
	startOffset = 0,
): { bytes: Uint8Array; endOffset: number } {
	const reader = new BitReader(data, startOffset);
	let out = new Uint8Array(Math.max(256, data.length * 4));
	let outLen = 0;
	const growOut = (need: number): void => {
		let cap = out.length;
		const target = outLen + need;
		while (cap < target) cap <<= 1;
		const next = new Uint8Array(cap);
		next.set(out.subarray(0, outLen));
		out = next;
	};

	let isFinal = 0;
	while (!isFinal) {
		isFinal = reader.readBits(1);
		const btype = reader.readBits(2);
		if (btype === 0) {
			const len = reader.readUint16LE();
			const nlen = reader.readUint16LE();
			if ((len ^ nlen) !== 0xffff) {
				throw new TypeError('Corrupt stored DEFLATE block length.');
			}
			const block = reader.readBytes(len);
			if (outLen + block.length > out.length) growOut(block.length);
			out.set(block, outLen);
			outLen += block.length;
		} else if (btype === 1 || btype === 2) {
			let litLenTree: HuffmanTree;
			let distTree: HuffmanTree;
			if (btype === 1) {
				const fixed = getFixedTrees();
				litLenTree = fixed.litLen;
				distTree = fixed.dist;
			} else {
				const hlit = reader.readBits(5) + 257;
				const hdist = reader.readBits(5) + 1;
				const hclen = reader.readBits(4) + 4;
				const codeLengths = new Uint8Array(19);
				for (let i = 0; i < hclen; i++) {
					codeLengths[CODE_LENGTH_ORDER[i]] = reader.readBits(3);
				}
				const codeTree = buildHuffmanTree(codeLengths);
				const totalCodes = hlit + hdist;
				const allLengths = new Uint8Array(totalCodes);
				let idx = 0;
				while (idx < totalCodes) {
					const sym = reader.decodeSymbol(codeTree);
					if (sym < 16) {
						allLengths[idx++] = sym;
					} else if (sym === 16) {
						if (idx === 0) {
							throw new TypeError('Invalid repeat code in DEFLATE stream.');
						}
						const repeat = reader.readBits(2) + 3;
						const prev = allLengths[idx - 1];
						for (let r = 0; r < repeat && idx < totalCodes; r++) {
							allLengths[idx++] = prev;
						}
					} else if (sym === 17) {
						const repeat = reader.readBits(3) + 3;
						for (let r = 0; r < repeat && idx < totalCodes; r++) {
							allLengths[idx++] = 0;
						}
					} else if (sym === 18) {
						const repeat = reader.readBits(7) + 11;
						for (let r = 0; r < repeat && idx < totalCodes; r++) {
							allLengths[idx++] = 0;
						}
					} else {
						throw new TypeError('Invalid code length symbol in DEFLATE.');
					}
				}
				litLenTree = buildHuffmanTree(allLengths.subarray(0, hlit));
				distTree = buildHuffmanTree(allLengths.subarray(hlit));
			}

			for (;;) {
				const sym = reader.decodeSymbol(litLenTree);
				if (sym < 256) {
					if (outLen === out.length) growOut(1);
					out[outLen++] = sym;
				} else if (sym === 256) {
					break;
				} else {
					const lenIdx = sym - 257;
					if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) {
						throw new TypeError('Invalid length symbol in DEFLATE stream.');
					}
					const length =
						LENGTH_BASE[lenIdx] + reader.readBits(LENGTH_EXTRA[lenIdx]);
					const distSym = reader.decodeSymbol(distTree);
					if (distSym < 0 || distSym >= DIST_BASE.length) {
						throw new TypeError('Invalid distance symbol in DEFLATE stream.');
					}
					const distance =
						DIST_BASE[distSym] + reader.readBits(DIST_EXTRA[distSym]);
					if (distance > outLen) {
						throw new TypeError('Invalid back-reference distance in DEFLATE.');
					}
					if (outLen + length > out.length) growOut(length);
					if (distance >= length) {
						out.copyWithin(
							outLen,
							outLen - distance,
							outLen - distance + length,
						);
						outLen += length;
					} else {
						for (let i = 0; i < length; i++) {
							out[outLen] = out[outLen - distance];
							outLen++;
						}
					}
				}
			}
		} else {
			throw new TypeError('Invalid DEFLATE block type 3.');
		}
	}

	return { bytes: out.slice(0, outLen), endOffset: reader.bytePosition };
}

function pureDecompress(
	input: Uint8Array,
	format: VirtualCompressionFormat,
): Uint8Array {
	if (format === 'deflate-raw') {
		return inflateRaw(input, 0).bytes;
	}
	if (format === 'deflate') {
		if (input.length < 6) {
			throw new TypeError('Truncated zlib stream.');
		}
		const cmf = input[0];
		const flg = input[1];
		if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0) {
			throw new TypeError('Invalid zlib header.');
		}
		let offset = 2;
		if ((flg & 0x20) !== 0) {
			offset += 4;
		}
		const { bytes, endOffset } = inflateRaw(input, offset);
		if (endOffset + 4 > input.length) {
			throw new TypeError('Truncated zlib Adler-32 trailer.');
		}
		const expected =
			((input[endOffset] << 24) |
				(input[endOffset + 1] << 16) |
				(input[endOffset + 2] << 8) |
				input[endOffset + 3]) >>>
			0;
		const actual = computeAdler32(bytes);
		if (expected !== actual) {
			throw new TypeError('zlib Adler-32 checksum mismatch.');
		}
		return bytes;
	}
	// gzip (RFC 1952)
	if (input.length < 18 || input[0] !== 0x1f || input[1] !== 0x8b) {
		throw new TypeError('Invalid gzip header.');
	}
	if (input[2] !== 0x08) {
		throw new TypeError('Unsupported gzip compression method.');
	}
	const flg = input[3];
	let offset = 10;
	if ((flg & 0x04) !== 0) {
		if (offset + 2 > input.length) {
			throw new TypeError('Truncated gzip FEXTRA header.');
		}
		const xlen = input[offset] | (input[offset + 1] << 8);
		offset += 2 + xlen;
	}
	if ((flg & 0x08) !== 0) {
		while (offset < input.length && input[offset] !== 0) offset++;
		offset++;
	}
	if ((flg & 0x10) !== 0) {
		while (offset < input.length && input[offset] !== 0) offset++;
		offset++;
	}
	if ((flg & 0x02) !== 0) {
		offset += 2;
	}
	if (offset > input.length) {
		throw new TypeError('Truncated gzip header.');
	}
	const { bytes, endOffset } = inflateRaw(input, offset);
	if (endOffset + 8 > input.length) {
		throw new TypeError('Truncated gzip trailer.');
	}
	const expectedCrc =
		(input[endOffset] |
			(input[endOffset + 1] << 8) |
			(input[endOffset + 2] << 16) |
			(input[endOffset + 3] << 24)) >>>
		0;
	const expectedSize =
		(input[endOffset + 4] |
			(input[endOffset + 5] << 8) |
			(input[endOffset + 6] << 16) |
			(input[endOffset + 7] << 24)) >>>
		0;
	const actualCrc = computeCrc32(bytes);
	if (expectedCrc !== actualCrc) {
		throw new TypeError('gzip CRC-32 checksum mismatch.');
	}
	if (bytes.length >>> 0 !== expectedSize) {
		throw new TypeError('gzip ISIZE mismatch.');
	}
	return bytes;
}

function createZlibTransformStream(
	mode: 'compress' | 'decompress',
	format: VirtualCompressionFormat,
	options?: VirtualCompressionOptions,
): VirtualTransformStream<BufferSource, Uint8Array> {
	const zlib = options?.forceFallback ? null : getNodeZlib();

	if (zlib) {
		let zstream: NodeZlibStreamLike | null = null;
		let streamError: Error | null = null;
		let pendingResolve: (() => void) | null = null;
		let pendingReject: ((err: Error) => void) | null = null;
		let ended = false;

		return new VirtualTransformStream<BufferSource, Uint8Array>({
			start(controller: VirtualTransformStreamDefaultController<Uint8Array>) {
				if (mode === 'compress') {
					zstream =
						format === 'gzip'
							? zlib.createGzip()
							: format === 'deflate'
								? zlib.createDeflate()
								: zlib.createDeflateRaw();
				} else {
					zstream =
						format === 'gzip'
							? zlib.createGunzip()
							: format === 'deflate'
								? zlib.createInflate()
								: zlib.createInflateRaw();
				}
				zstream.on('data', (chunk: Uint8Array) => {
					const copy = new Uint8Array(chunk.byteLength);
					copy.set(chunk);
					try {
						controller.enqueue(copy);
					} catch {
						// Downstream stream may already be cancelled or closed.
					}
				});
				zstream.on('error', (err: Error) => {
					const typeErr = new TypeError(
						`Compression stream error: ${err.message}`,
					);
					streamError = typeErr;
					try {
						controller.error(typeErr);
					} catch {
						// Downstream stream may already be errored or closed.
					}
					if (pendingReject) {
						const rej = pendingReject;
						pendingReject = null;
						pendingResolve = null;
						rej(typeErr);
					}
				});
				zstream.on('end', () => {
					ended = true;
					if (pendingResolve) {
						const res = pendingResolve;
						pendingResolve = null;
						pendingReject = null;
						res();
					}
				});
			},
			transform(chunk: BufferSource) {
				const bytes = toUint8Array(chunk);
				if (streamError) {
					return Promise.reject(streamError);
				}
				if (!zstream) {
					return Promise.reject(
						new TypeError('Compression stream is not initialized.'),
					);
				}
				return new Promise<void>((resolve, reject) => {
					pendingResolve = resolve;
					pendingReject = reject;
					zstream!.write(bytes, (err) => {
						if (pendingResolve !== resolve) return;
						pendingResolve = null;
						pendingReject = null;
						if (err) {
							reject(new TypeError(`Compression stream error: ${err.message}`));
						} else if (streamError) {
							reject(streamError);
						} else {
							resolve();
						}
					});
				});
			},
			flush() {
				if (streamError) {
					return Promise.reject(streamError);
				}
				if (ended || !zstream) {
					return Promise.resolve();
				}
				return new Promise<void>((resolve, reject) => {
					pendingResolve = resolve;
					pendingReject = reject;
					zstream!.end();
				});
			},
		});
	}

	// Pure-JS fallback
	const buffered: Uint8Array[] = [];
	return new VirtualTransformStream<BufferSource, Uint8Array>({
		transform(
			chunk: BufferSource,
			controller: VirtualTransformStreamDefaultController<Uint8Array>,
		) {
			try {
				const bytes = toUint8Array(chunk);
				const copy = new Uint8Array(bytes.byteLength);
				copy.set(bytes);
				buffered.push(copy);
			} catch (err) {
				controller.error(err);
				throw err;
			}
		},
		flush(controller: VirtualTransformStreamDefaultController<Uint8Array>) {
			try {
				const merged = concatBytes(buffered);
				buffered.length = 0;
				const result =
					mode === 'compress'
						? pureCompress(merged, format)
						: pureDecompress(merged, format);
				if (result.byteLength > 0) {
					controller.enqueue(result);
				}
			} catch (err) {
				controller.error(err);
				throw err;
			}
		},
	});
}

export class VirtualCompressionStream {
	get [Symbol.toStringTag](): string {
		return 'CompressionStream';
	}
	readonly readable: VirtualReadableStream<Uint8Array>;
	readonly writable: VirtualWritableStream<BufferSource>;

	constructor(format: string, options?: VirtualCompressionOptions) {
		const validFormat = validateCompressionFormat(format);
		const transform = createZlibTransformStream(
			'compress',
			validFormat,
			options,
		);
		this.readable = transform.readable;
		this.writable = transform.writable;
	}
}

export class VirtualDecompressionStream {
	get [Symbol.toStringTag](): string {
		return 'DecompressionStream';
	}
	readonly readable: VirtualReadableStream<Uint8Array>;
	readonly writable: VirtualWritableStream<BufferSource>;

	constructor(format: string, options?: VirtualCompressionOptions) {
		const validFormat = validateCompressionFormat(format);
		const transform = createZlibTransformStream(
			'decompress',
			validFormat,
			options,
		);
		this.readable = transform.readable;
		this.writable = transform.writable;
	}
}

// ---------------------------------------------------------------------------
// 2. VirtualFileReader, VirtualFileList, VirtualDataTransfer (+ Item / List)
// ---------------------------------------------------------------------------

export class VirtualFileReader extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'FileReader';
	}
	static readonly EMPTY = 0 as const;
	static readonly LOADING = 1 as const;
	static readonly DONE = 2 as const;

	readonly EMPTY = 0 as const;
	readonly LOADING = 1 as const;
	readonly DONE = 2 as const;

	private _readyState: 0 | 1 | 2 = 0;
	private _result: string | ArrayBuffer | null = null;
	private _error: VirtualDOMException | null = null;
	private _readToken = 0;

	private _onloadstart = new EventHandlerSlot<VirtualProgressEvent>();
	private _onprogress = new EventHandlerSlot<VirtualProgressEvent>();
	private _onload = new EventHandlerSlot<VirtualProgressEvent>();
	private _onabort = new EventHandlerSlot<VirtualProgressEvent>();
	private _onerror = new EventHandlerSlot<VirtualProgressEvent>();
	private _onloadend = new EventHandlerSlot<VirtualProgressEvent>();

	get readyState(): 0 | 1 | 2 {
		return this._readyState;
	}

	get result(): string | ArrayBuffer | null {
		return this._result;
	}

	get error(): VirtualDOMException | null {
		return this._error;
	}

	get onloadstart(): EventHandlerFn<VirtualProgressEvent> {
		return this._onloadstart.get();
	}
	set onloadstart(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onloadstart.set(this, 'loadstart', fn);
	}

	get onprogress(): EventHandlerFn<VirtualProgressEvent> {
		return this._onprogress.get();
	}
	set onprogress(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onprogress.set(this, 'progress', fn);
	}

	get onload(): EventHandlerFn<VirtualProgressEvent> {
		return this._onload.get();
	}
	set onload(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onload.set(this, 'load', fn);
	}

	get onabort(): EventHandlerFn<VirtualProgressEvent> {
		return this._onabort.get();
	}
	set onabort(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onabort.set(this, 'abort', fn);
	}

	get onerror(): EventHandlerFn<VirtualProgressEvent> {
		return this._onerror.get();
	}
	set onerror(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onerror.set(this, 'error', fn);
	}

	get onloadend(): EventHandlerFn<VirtualProgressEvent> {
		return this._onloadend.get();
	}
	set onloadend(fn: EventHandlerFn<VirtualProgressEvent>) {
		this._onloadend.set(this, 'loadend', fn);
	}

	readAsArrayBuffer(blob: VirtualBlob): void {
		this._startRead(blob, (bytes) => {
			const copy = new Uint8Array(bytes.byteLength);
			copy.set(bytes);
			return copy.buffer;
		});
	}

	readAsText(blob: VirtualBlob, encoding = 'utf-8'): void {
		const label = encoding ? String(encoding) : 'utf-8';
		this._startRead(blob, (bytes) => {
			const decoder = new VirtualTextDecoder(label);
			return decoder.decode(bytes);
		});
	}

	readAsDataURL(blob: VirtualBlob): void {
		const mimeType = blob.type || 'application/octet-stream';
		this._startRead(blob, (bytes) => {
			return `data:${mimeType};base64,${encodeBase64(bytes)}`;
		});
	}

	readAsBinaryString(blob: VirtualBlob): void {
		this._startRead(blob, (bytes) => {
			const len = bytes.byteLength;
			let out = '';
			for (let i = 0; i < len; i += 0x2000) {
				out += String.fromCharCode.apply(
					null,
					bytes.subarray(i, Math.min(i + 0x2000, len)) as unknown as number[],
				);
			}
			return out;
		});
	}

	abort(): void {
		if (
			this._readyState === VirtualFileReader.EMPTY ||
			this._readyState === VirtualFileReader.DONE
		) {
			this._result = null;
			return;
		}
		this._readToken++;
		this._result = null;
		this._readyState = VirtualFileReader.DONE;
		this.dispatchEvent(
			new VirtualProgressEvent('abort', {
				lengthComputable: false,
				loaded: 0,
				total: 0,
			}),
		);
		this.dispatchEvent(
			new VirtualProgressEvent('loadend', {
				lengthComputable: false,
				loaded: 0,
				total: 0,
			}),
		);
	}

	private _startRead(
		blob: VirtualBlob,
		convert: (bytes: Uint8Array) => string | ArrayBuffer,
	): void {
		if (!(blob instanceof VirtualBlob)) {
			throw new TypeError(
				"Failed to execute read on 'FileReader': parameter 1 is not of type 'Blob'.",
			);
		}
		if (this._readyState === VirtualFileReader.LOADING) {
			throw new VirtualDOMException(
				'The object is already busy reading Blobs.',
				'InvalidStateError',
			);
		}

		this._readyState = VirtualFileReader.LOADING;
		this._result = null;
		this._error = null;
		const token = ++this._readToken;
		const total = blob.size;

		scheduleMicrotask(() => {
			if (this._readToken !== token) return;
			this.dispatchEvent(
				new VirtualProgressEvent('loadstart', {
					lengthComputable: true,
					loaded: 0,
					total,
				}),
			);
			if (this._readToken !== token) return;
			try {
				const bytes = blob._rawBytes();
				const converted = convert(bytes);
				if (this._readToken !== token) return;
				this._result = converted;
				// W3C File API fires progress while readyState is still LOADING, then
				// transitions to DONE before dispatching load and loadend.
				this.dispatchEvent(
					new VirtualProgressEvent('progress', {
						lengthComputable: true,
						loaded: total,
						total,
					}),
				);
				if (this._readToken !== token) return;
				this._readyState = VirtualFileReader.DONE;
				this.dispatchEvent(
					new VirtualProgressEvent('load', {
						lengthComputable: true,
						loaded: total,
						total,
					}),
				);
				if (this._readToken !== token) return;
				this.dispatchEvent(
					new VirtualProgressEvent('loadend', {
						lengthComputable: true,
						loaded: total,
						total,
					}),
				);
			} catch (err) {
				if (this._readToken !== token) return;
				this._result = null;
				this._error =
					err instanceof VirtualDOMException
						? err
						: new VirtualDOMException(
								err instanceof Error ? err.message : String(err),
								'NotReadableError',
							);
				this._readyState = VirtualFileReader.DONE;
				this.dispatchEvent(
					new VirtualProgressEvent('error', {
						lengthComputable: false,
						loaded: 0,
						total,
					}),
				);
				if (this._readToken !== token) return;
				this.dispatchEvent(
					new VirtualProgressEvent('loadend', {
						lengthComputable: false,
						loaded: 0,
						total,
					}),
				);
			}
		});
	}
}

export class VirtualFileList implements Iterable<VirtualFile> {
	get [Symbol.toStringTag](): string {
		return 'FileList';
	}
	[index: number]: VirtualFile | undefined;
	private _getFiles: () => readonly VirtualFile[];

	constructor(
		source: Iterable<VirtualFile> | (() => readonly VirtualFile[]) = [],
	) {
		if (typeof source === 'function') {
			this._getFiles = source;
		} else {
			const copy = Array.from(source);
			this._getFiles = () => copy;
		}

		return new Proxy(this, {
			get(target, prop, receiver) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return target._getFiles()[idx];
					}
				}
				const value = Reflect.get(target, prop, target);
				if (typeof value === 'function') {
					return value.bind(target);
				}
				return value ?? Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return idx < target._getFiles().length;
					}
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const files = target._getFiles();
				const keys: (string | symbol)[] = [];
				for (let i = 0; i < files.length; i++) {
					keys.push(String(i));
				}
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					const files = target._getFiles();
					if (
						Number.isInteger(idx) &&
						idx >= 0 &&
						idx < files.length &&
						String(idx) === prop
					) {
						return {
							enumerable: true,
							configurable: true,
							writable: false,
							value: files[idx],
						};
					}
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	get length(): number {
		return this._getFiles().length;
	}

	item(index: number): VirtualFile | null {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0) return null;
		return this._getFiles()[idx] ?? null;
	}

	*[Symbol.iterator](): IterableIterator<VirtualFile> {
		const files = this._getFiles();
		for (let i = 0; i < files.length; i++) {
			yield files[i];
		}
	}
}

export class VirtualDataTransferItem {
	get [Symbol.toStringTag](): string {
		return 'DataTransferItem';
	}
	readonly kind: 'string' | 'file';
	readonly type: string;
	private _stringData: string | null;
	private _fileData: VirtualFile | null;

	/** @internal */
	constructor(
		kind: 'string' | 'file',
		type: string,
		stringData: string | null,
		fileData: VirtualFile | null,
	) {
		this.kind = kind;
		this.type = type;
		this._stringData = stringData;
		this._fileData = fileData;
	}

	/** @internal */
	_getStringSync(): string | null {
		return this._stringData;
	}

	/** @internal */
	_setStringSync(data: string): void {
		this._stringData = data;
	}

	getAsString(callback: ((data: string) => void) | null): void {
		if (this.kind !== 'string' || typeof callback !== 'function') {
			return;
		}
		const value = this._stringData ?? '';
		scheduleMicrotask(() => {
			callback(value);
		});
	}

	getAsFile(): VirtualFile | null {
		if (this.kind !== 'file') return null;
		return this._fileData;
	}

	webkitGetAsEntry(): null {
		return null;
	}

	getAsFileSystemHandle(): Promise<null> {
		return Promise.resolve(null);
	}
}

export class VirtualDataTransferItemList implements Iterable<VirtualDataTransferItem> {
	get [Symbol.toStringTag](): string {
		return 'DataTransferItemList';
	}
	[index: number]: VirtualDataTransferItem | undefined;
	private _items: VirtualDataTransferItem[] = [];

	constructor() {
		return new Proxy(this, {
			get(target, prop, receiver) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return target._items[idx];
					}
				}
				const value = Reflect.get(target, prop, target);
				if (typeof value === 'function') {
					return value.bind(target);
				}
				return value ?? Reflect.get(target, prop, receiver);
			},
			has(target, prop) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					if (Number.isInteger(idx) && idx >= 0 && String(idx) === prop) {
						return idx < target._items.length;
					}
				}
				return Reflect.has(target, prop);
			},
			ownKeys(target) {
				const keys: (string | symbol)[] = [];
				for (let i = 0; i < target._items.length; i++) {
					keys.push(String(i));
				}
				return keys;
			},
			getOwnPropertyDescriptor(target, prop) {
				if (typeof prop === 'string') {
					const idx = Number(prop);
					if (
						Number.isInteger(idx) &&
						idx >= 0 &&
						idx < target._items.length &&
						String(idx) === prop
					) {
						return {
							enumerable: true,
							configurable: true,
							writable: false,
							value: target._items[idx],
						};
					}
				}
				return Reflect.getOwnPropertyDescriptor(target, prop);
			},
		});
	}

	/** @internal */
	_rawItems(): VirtualDataTransferItem[] {
		return this._items;
	}

	get length(): number {
		return this._items.length;
	}

	add(data: VirtualFile): VirtualDataTransferItem | null;
	add(data: string, type: string): VirtualDataTransferItem | null;
	add(
		data: string | VirtualFile,
		type?: string,
	): VirtualDataTransferItem | null {
		if (data instanceof VirtualFile) {
			const item = new VirtualDataTransferItem('file', data.type, null, data);
			this._items.push(item);
			return item;
		}
		if (type === undefined) {
			throw new TypeError(
				"Failed to execute 'add' on 'DataTransferItemList': 2 arguments required when adding a string.",
			);
		}
		const normalizedType = String(type).toLowerCase();
		for (let i = 0; i < this._items.length; i++) {
			if (
				this._items[i].kind === 'string' &&
				this._items[i].type === normalizedType
			) {
				throw new VirtualDOMException(
					`An item already exists for type '${normalizedType}'.`,
					'NotSupportedError',
				);
			}
		}
		const item = new VirtualDataTransferItem(
			'string',
			normalizedType,
			String(data),
			null,
		);
		this._items.push(item);
		return item;
	}

	remove(index: number): void {
		const idx = Math.trunc(Number(index));
		if (Number.isFinite(idx) && idx >= 0 && idx < this._items.length) {
			this._items.splice(idx, 1);
		}
	}

	clear(): void {
		this._items.length = 0;
	}

	*[Symbol.iterator](): IterableIterator<VirtualDataTransferItem> {
		for (let i = 0; i < this._items.length; i++) {
			yield this._items[i];
		}
	}
}

export type VirtualDropEffect = 'none' | 'copy' | 'link' | 'move';
export type VirtualEffectAllowed =
	| 'none'
	| 'copy'
	| 'copyLink'
	| 'copyMove'
	| 'link'
	| 'linkMove'
	| 'move'
	| 'all'
	| 'uninitialized';

function isValidDropEffect(v: string): boolean {
	return v === 'none' || v === 'copy' || v === 'link' || v === 'move';
}
function isValidEffectAllowed(v: string): boolean {
	switch (v) {
		case 'none':
		case 'copy':
		case 'copyLink':
		case 'copyMove':
		case 'link':
		case 'linkMove':
		case 'move':
		case 'all':
		case 'uninitialized':
			return true;
		default:
			return false;
	}
}

function normalizeDataTransferFormat(format: string): string {
	switch (format) {
		case 'text':
		case 'Text':
		case 'text/plain':
			return 'text/plain';
		case 'url':
		case 'URL':
		case 'text/uri-list':
			return 'text/uri-list';
		case 'text/html':
			return 'text/html';
		default: {
			const lower = String(format).toLowerCase();
			if (lower === 'text') return 'text/plain';
			if (lower === 'url') return 'text/uri-list';
			return lower;
		}
	}
}

export class VirtualDataTransfer {
	get [Symbol.toStringTag](): string {
		return 'DataTransfer';
	}
	private _dropEffect: VirtualDropEffect = 'none';
	private _effectAllowed: VirtualEffectAllowed = 'uninitialized';
	private _items: VirtualDataTransferItemList;
	private _files: VirtualFileList;
	private _dragImage: { image: unknown; x: number; y: number } | null = null;
	private _dragElements: unknown[] = [];

	constructor() {
		this._items = new VirtualDataTransferItemList();
		this._files = new VirtualFileList(() => {
			const out: VirtualFile[] = [];
			const raw = this._items._rawItems();
			for (let i = 0; i < raw.length; i++) {
				if (raw[i].kind === 'file') {
					const file = raw[i].getAsFile();
					if (file) out.push(file);
				}
			}
			return out;
		});
	}

	get dropEffect(): VirtualDropEffect {
		return this._dropEffect;
	}

	set dropEffect(value: VirtualDropEffect) {
		if (isValidDropEffect(String(value))) {
			this._dropEffect = value;
		}
	}

	get effectAllowed(): VirtualEffectAllowed {
		return this._effectAllowed;
	}

	set effectAllowed(value: VirtualEffectAllowed) {
		if (isValidEffectAllowed(String(value))) {
			this._effectAllowed = value;
		}
	}

	get items(): VirtualDataTransferItemList {
		return this._items;
	}

	get files(): VirtualFileList {
		return this._files;
	}

	get types(): readonly string[] {
		const result: string[] = [];
		let hasFiles = false;
		const raw = this._items._rawItems();
		for (let i = 0; i < raw.length; i++) {
			if (raw[i].kind === 'string') {
				result.push(raw[i].type);
			} else if (raw[i].kind === 'file') {
				hasFiles = true;
			}
		}
		if (hasFiles) {
			result.push('Files');
		}
		return Object.freeze(result);
	}

	getData(format: string): string {
		const normalized = normalizeDataTransferFormat(format);
		const isUrl =
			typeof format === 'string'
				? format.length === 3 &&
					(format.charCodeAt(0) | 32) === 117 &&
					(format.charCodeAt(1) | 32) === 114 &&
					(format.charCodeAt(2) | 32) === 108
				: String(format).toLowerCase() === 'url';
		const raw = this._items._rawItems();
		for (let i = 0; i < raw.length; i++) {
			if (raw[i].kind === 'string' && raw[i].type === normalized) {
				const value = raw[i]._getStringSync() ?? '';
				if (isUrl) {
					const len = value.length;
					let pos = 0;
					while (pos < len) {
						let nl = value.indexOf('\n', pos);
						if (nl === -1) nl = len;
						const end =
							nl > pos && value.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
						let s = pos;
						let e = end;
						while (s < e && value.charCodeAt(s) <= 32) s++;
						while (e > s && value.charCodeAt(e - 1) <= 32) e--;
						if (s < e && value.charCodeAt(s) !== 35) {
							return value.slice(s, e);
						}
						pos = nl + 1;
					}
					return '';
				}
				return value;
			}
		}
		return '';
	}

	setData(format: string, data: string): void {
		const normalized = normalizeDataTransferFormat(format);
		const value = String(data);
		const raw = this._items._rawItems();
		for (let i = 0; i < raw.length; i++) {
			if (raw[i].kind === 'string' && raw[i].type === normalized) {
				raw[i]._setStringSync(value);
				return;
			}
		}
		this._items.add(value, normalized);
	}

	clearData(format?: string): void {
		const raw = this._items._rawItems();
		if (format === undefined) {
			for (let i = raw.length - 1; i >= 0; i--) {
				if (raw[i].kind === 'string') {
					raw.splice(i, 1);
				}
			}
			return;
		}
		const normalized = normalizeDataTransferFormat(format);
		for (let i = raw.length - 1; i >= 0; i--) {
			if (raw[i].kind === 'string' && raw[i].type === normalized) {
				raw.splice(i, 1);
			}
		}
	}

	setDragImage(image: unknown, x: number, y: number): void {
		const rx = Number(x);
		const ry = Number(y);
		this._dragImage = {
			image,
			x: Number.isFinite(rx) ? Math.trunc(rx) : 0,
			y: Number.isFinite(ry) ? Math.trunc(ry) : 0,
		};
	}

	addElement(element: unknown): void {
		if (element !== null && element !== undefined) {
			this._dragElements.push(element);
		}
	}

	/** @internal */
	_getDragImage(): { image: unknown; x: number; y: number } | null {
		return this._dragImage;
	}
}

// ---------------------------------------------------------------------------
// 3. Wave 3 Event Subclasses
// ---------------------------------------------------------------------------

export interface VirtualClipboardEventInit extends VirtualEventInit {
	clipboardData?: VirtualDataTransfer | null;
}

export class VirtualClipboardEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'ClipboardEvent';
	}
	readonly clipboardData: VirtualDataTransfer | null;

	constructor(type: string, init: VirtualClipboardEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.clipboardData = opts.clipboardData ?? null;
	}
}

export interface VirtualDragEventInit extends VirtualMouseEventInit {
	dataTransfer?: VirtualDataTransfer | null;
}

export class VirtualDragEvent extends VirtualMouseEvent {
	get [Symbol.toStringTag](): string {
		return 'DragEvent';
	}
	readonly dataTransfer: VirtualDataTransfer | null;

	constructor(type: string, init: VirtualDragEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.dataTransfer = opts.dataTransfer ?? null;
	}
}

export interface VirtualAnimationEventInit extends VirtualEventInit {
	animationName?: string;
	elapsedTime?: number;
	pseudoElement?: string;
}

function readEventStr(value: unknown): string {
	return value !== undefined ? String(value) : '';
}

function readEventUint(value: unknown): number {
	if (value === undefined) return 0;
	const n = Math.trunc(Number(value));
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

export class VirtualAnimationEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'AnimationEvent';
	}
	readonly animationName: string;
	readonly elapsedTime: number;
	readonly pseudoElement: string;

	constructor(type: string, init: VirtualAnimationEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const animationName = opts.animationName;
		const elapsedTime = opts.elapsedTime;
		const pseudoElement = opts.pseudoElement;
		this.animationName =
			animationName !== undefined ? String(animationName) : '';
		this.elapsedTime = elapsedTime !== undefined ? Number(elapsedTime) : 0.0;
		this.pseudoElement =
			pseudoElement !== undefined ? String(pseudoElement) : '';
	}
}

export interface VirtualTransitionEventInit extends VirtualEventInit {
	propertyName?: string;
	elapsedTime?: number;
	pseudoElement?: string;
}

export class VirtualTransitionEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'TransitionEvent';
	}
	readonly propertyName: string;
	readonly elapsedTime: number;
	readonly pseudoElement: string;

	constructor(type: string, init: VirtualTransitionEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		const propertyName = opts.propertyName;
		const elapsedTime = opts.elapsedTime;
		const pseudoElement = opts.pseudoElement;
		this.propertyName = propertyName !== undefined ? String(propertyName) : '';
		this.elapsedTime = elapsedTime !== undefined ? Number(elapsedTime) : 0.0;
		this.pseudoElement =
			pseudoElement !== undefined ? String(pseudoElement) : '';
	}
}

export class VirtualBeforeUnloadEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'BeforeUnloadEvent';
	}
	private _returnValue = '';

	constructor(type = 'beforeunload', init: VirtualEventInit | null = {}) {
		super(type, init ?? {});
	}

	get returnValue(): string {
		return this._returnValue;
	}

	set returnValue(value: string) {
		this._returnValue = String(value);
		if (this._returnValue !== '' && this.cancelable) {
			this.preventDefault();
		}
	}
}

export interface VirtualPageTransitionEventInit extends VirtualEventInit {
	persisted?: boolean;
}

export class VirtualPageTransitionEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'PageTransitionEvent';
	}
	readonly persisted: boolean;

	constructor(type: string, init: VirtualPageTransitionEventInit | null = {}) {
		const opts = init ?? {};
		super(type, opts);
		this.persisted = Boolean(opts.persisted);
	}
}

export type VirtualSecurityPolicyViolationEventDisposition =
	'enforce' | 'report';

export interface VirtualSecurityPolicyViolationEventInit extends VirtualEventInit {
	documentURI?: string;
	referrer?: string;
	blockedURI?: string;
	violatedDirective?: string;
	effectiveDirective?: string;
	originalPolicy?: string;
	sourceFile?: string;
	sample?: string;
	disposition?: VirtualSecurityPolicyViolationEventDisposition;
	statusCode?: number;
	lineNumber?: number;
	columnNumber?: number;
}

export class VirtualSecurityPolicyViolationEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'SecurityPolicyViolationEvent';
	}
	readonly documentURI: string;
	readonly referrer: string;
	readonly blockedURI: string;
	readonly violatedDirective: string;
	readonly effectiveDirective: string;
	readonly originalPolicy: string;
	readonly sourceFile: string;
	readonly sample: string;
	readonly disposition: VirtualSecurityPolicyViolationEventDisposition;
	readonly statusCode: number;
	readonly lineNumber: number;
	readonly columnNumber: number;

	constructor(
		type: string,
		init: VirtualSecurityPolicyViolationEventInit | null = {},
	) {
		const opts = init ?? {};
		super(type, opts);
		const documentURI = opts.documentURI;
		const referrer = opts.referrer;
		const blockedURI = opts.blockedURI;
		const violatedDirective = opts.violatedDirective;
		const effectiveDirective = opts.effectiveDirective;
		const originalPolicy = opts.originalPolicy;
		const sourceFile = opts.sourceFile;
		const sample = opts.sample;
		const statusCode = opts.statusCode;
		const lineNumber = opts.lineNumber;
		const columnNumber = opts.columnNumber;
		this.documentURI = documentURI !== undefined ? String(documentURI) : '';
		this.referrer = referrer !== undefined ? String(referrer) : '';
		this.blockedURI = blockedURI !== undefined ? String(blockedURI) : '';
		this.violatedDirective =
			violatedDirective !== undefined ? String(violatedDirective) : '';
		this.effectiveDirective =
			effectiveDirective !== undefined ? String(effectiveDirective) : '';
		this.originalPolicy =
			originalPolicy !== undefined ? String(originalPolicy) : '';
		this.sourceFile = sourceFile !== undefined ? String(sourceFile) : '';
		this.sample = sample !== undefined ? String(sample) : '';
		this.disposition = opts.disposition === 'report' ? 'report' : 'enforce';
		const toNonNegativeInt = (value: unknown): number => {
			const n = Number(value);
			return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
		};
		this.statusCode =
			statusCode !== undefined ? toNonNegativeInt(statusCode) : 0;
		this.lineNumber =
			lineNumber !== undefined ? toNonNegativeInt(lineNumber) : 0;
		this.columnNumber =
			columnNumber !== undefined ? toNonNegativeInt(columnNumber) : 0;
	}
}

// ---------------------------------------------------------------------------
// 4. VirtualCustomElementRegistry
// ---------------------------------------------------------------------------

export interface VirtualCustomElementCallbacks {
	connectedCallback?: () => void;
	disconnectedCallback?: () => void;
	adoptedCallback?: () => void;
	attributeChangedCallback?: (
		name: string,
		oldValue: string | null,
		newValue: string | null,
	) => void;
}

export interface VirtualCustomElementConstructor {
	new (...args: unknown[]): object;
	prototype: VirtualCustomElementCallbacks & Record<string, unknown>;
	observedAttributes?: Iterable<string>;
}

export interface VirtualElementDefinitionOptions {
	extends?: string;
}

interface CustomElementDefinition {
	name: string;
	constructor: VirtualCustomElementConstructor;
	localName: string;
	observedAttributes: Set<string>;
	connectedCallback: (() => void) | null;
	disconnectedCallback: (() => void) | null;
	adoptedCallback: (() => void) | null;
	attributeChangedCallback:
		| ((name: string, oldValue: string | null, newValue: string | null) => void)
		| null;
}

interface PendingWhenDefined {
	promise: Promise<VirtualCustomElementConstructor>;
	resolve: (ctor: VirtualCustomElementConstructor) => void;
}

function isReservedCustomElementName(name: string): boolean {
	switch (name) {
		case 'annotation-xml':
		case 'color-profile':
		case 'font-face':
		case 'font-face-src':
		case 'font-face-uri':
		case 'font-face-format':
		case 'font-face-name':
		case 'missing-glyph':
			return true;
		default:
			return false;
	}
}

// Potential custom element name grammar (HTML spec section 4.13.2)
const CUSTOM_ELEMENT_NAME_RE =
	/^[a-z][-.0-9_a-z\u00b7\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u037d\u037f-\u1fff\u200c-\u200d\u203f-\u2040\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd]*-[-.0-9_a-z\u00b7\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u037d\u037f-\u1fff\u200c-\u200d\u203f-\u2040\u2070-\u218f\u2c00-\u2fef\u3001-\ud7ff\uf900-\ufdcf\ufdf0-\ufffd]*$/;

function isValidCustomElementName(name: string): boolean {
	if (typeof name !== 'string' || name.length === 0) return false;
	if (isReservedCustomElementName(name)) return false;
	return CUSTOM_ELEMENT_NAME_RE.test(name);
}

function isNodeConnected(node: VirtualNode): boolean {
	let cur: VirtualNode | null = node;
	while (cur) {
		if (cur instanceof VirtualDocument) return true;
		cur = cur.parentNode;
	}
	return false;
}

export class VirtualCustomElementRegistry {
	get [Symbol.toStringTag](): string {
		return 'CustomElementRegistry';
	}
	private _byName = new Map<string, CustomElementDefinition>();
	private _byCtor = new Map<VirtualCustomElementConstructor, string>();
	private _pending = new Map<string, PendingWhenDefined>();
	private _upgraded = new WeakSet<VirtualElement>();
	private _hasCustomized = false;
	private _root: VirtualNode | null;

	constructor(root: VirtualNode | null = null) {
		this._root = root;
	}

	define(
		name: string,
		constructor: VirtualCustomElementConstructor,
		options?: VirtualElementDefinitionOptions,
	): void {
		const strName = String(name);
		if (!isValidCustomElementName(strName)) {
			throw new VirtualDOMException(
				`'${strName}' is not a valid custom element name.`,
				'SyntaxError',
			);
		}
		if (typeof constructor !== 'function') {
			throw new TypeError(
				"Failed to execute 'define' on 'CustomElementRegistry': parameter 2 is not a constructor.",
			);
		}
		if (this._byName.has(strName)) {
			throw new VirtualDOMException(
				`The name '${strName}' has already been used with this registry.`,
				'NotSupportedError',
			);
		}
		if (this._byCtor.has(constructor)) {
			throw new VirtualDOMException(
				'This constructor has already been used with this registry.',
				'NotSupportedError',
			);
		}

		const rawExtends = options?.extends;
		const extendsTag =
			rawExtends !== undefined ? String(rawExtends).toLowerCase() : null;
		if (extendsTag !== null && isValidCustomElementName(extendsTag)) {
			throw new VirtualDOMException(
				`Cannot extend custom element '${extendsTag}'.`,
				'NotSupportedError',
			);
		}

		const proto = constructor.prototype;
		if (proto === null || typeof proto !== 'object') {
			throw new TypeError(
				"Failed to execute 'define' on 'CustomElementRegistry': constructor prototype is not an object.",
			);
		}

		const observedAttributes = new Set<string>();
		const rawObserved = constructor.observedAttributes;
		if (rawObserved !== undefined) {
			for (const attr of rawObserved) {
				observedAttributes.add(String(attr));
			}
		}

		const def: CustomElementDefinition = {
			name: strName,
			constructor,
			localName: extendsTag ?? strName,
			observedAttributes,
			connectedCallback:
				typeof proto.connectedCallback === 'function'
					? proto.connectedCallback
					: null,
			disconnectedCallback:
				typeof proto.disconnectedCallback === 'function'
					? proto.disconnectedCallback
					: null,
			adoptedCallback:
				typeof proto.adoptedCallback === 'function'
					? proto.adoptedCallback
					: null,
			attributeChangedCallback:
				typeof proto.attributeChangedCallback === 'function'
					? proto.attributeChangedCallback
					: null,
		};

		if (extendsTag !== null) this._hasCustomized = true;
		this._byName.set(strName, def);
		this._byCtor.set(constructor, strName);

		const pending = this._pending.get(strName);
		if (pending) {
			this._pending.delete(strName);
			pending.resolve(constructor);
		}

		if (this._root) {
			this.upgrade(this._root);
		}
	}

	get(name: string): VirtualCustomElementConstructor | undefined {
		return this._byName.get(String(name))?.constructor;
	}

	getName(constructor: VirtualCustomElementConstructor): string | null {
		return this._byCtor.get(constructor) ?? null;
	}

	whenDefined(name: string): Promise<VirtualCustomElementConstructor> {
		const strName = String(name);
		if (!isValidCustomElementName(strName)) {
			return Promise.reject(
				new VirtualDOMException(
					`'${strName}' is not a valid custom element name.`,
					'SyntaxError',
				),
			);
		}
		const existing = this._byName.get(strName);
		if (existing) {
			return Promise.resolve(existing.constructor);
		}
		const pending = this._pending.get(strName);
		if (pending) {
			return pending.promise;
		}
		let resolve!: (ctor: VirtualCustomElementConstructor) => void;
		const promise = new Promise<VirtualCustomElementConstructor>((res) => {
			resolve = res;
		});
		this._pending.set(strName, { promise, resolve });
		return promise;
	}

	upgrade(root: VirtualNode): void {
		if (!(root instanceof VirtualNode)) {
			throw new TypeError(
				"Failed to execute 'upgrade' on 'CustomElementRegistry': parameter 1 is not of type 'Node'.",
			);
		}
		if (this._byName.size === 0) return;
		const stack: VirtualNode[] = [root];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node instanceof VirtualElement) {
				this._upgradeElement(node);
			}
			const children = node.childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				stack.push(children[i]);
			}
		}
	}

	initialize(root: VirtualNode): void {
		this.upgrade(root);
	}

	private _upgradeElement(element: VirtualElement): void {
		if (this._byName.size === 0 || this._upgraded.has(element)) return;
		const rawTag = element.tagName;
		const isAttr = this._hasCustomized ? element.getAttribute('is') : null;
		if (!isAttr && !rawTag.includes('-')) return;
		const tagLower = rawTag.toLowerCase();
		const lookupName = isAttr ? isAttr.toLowerCase() : tagLower;
		const def = this._byName.get(lookupName);
		if (!def || def.localName !== tagLower) return;

		this._upgraded.add(element);

		const proto = def.constructor.prototype;
		if (proto instanceof VirtualElement) {
			Object.setPrototypeOf(element, proto);
		} else {
			// Copy prototype methods onto element when constructor does not inherit
			// from VirtualElement (e.g. standalone test classes).
			for (const key of Object.getOwnPropertyNames(proto)) {
				if (key === 'constructor') continue;
				const desc = Object.getOwnPropertyDescriptor(proto, key);
				if (desc) {
					Object.defineProperty(element, key, desc);
				}
			}
		}

		if (def.attributeChangedCallback && def.observedAttributes.size > 0) {
			for (const attrName of def.observedAttributes) {
				const value = element.getAttribute(attrName);
				if (value !== null) {
					def.attributeChangedCallback.call(element, attrName, null, value);
				}
			}
		}

		if (def.connectedCallback && isNodeConnected(element)) {
			def.connectedCallback.call(element);
		}
	}
}

// ---------------------------------------------------------------------------
// 5. VirtualSelection
// ---------------------------------------------------------------------------

function getSelectionNodeLength(node: VirtualNode): number {
	if (node instanceof VirtualText || node instanceof VirtualComment) {
		return node.data.length;
	}
	return node.childNodes.length;
}

function getSelectionRoot(node: VirtualNode): VirtualNode {
	let cur = node;
	while (cur.parentNode) {
		cur = cur.parentNode;
	}
	return cur;
}

function getSelectionAncestors(node: VirtualNode): VirtualNode[] {
	const list: VirtualNode[] = [];
	let cur: VirtualNode | null = node;
	while (cur) {
		list.push(cur);
		cur = cur.parentNode;
	}
	return list;
}

function selectionChildIndex(node: VirtualNode): number {
	const parent = node.parentNode;
	if (!parent) return -1;
	return parent.childNodes.indexOf(node);
}

function compareSelectionPoints(
	nodeA: VirtualNode,
	offsetA: number,
	nodeB: VirtualNode,
	offsetB: number,
): number {
	if (nodeA === nodeB) {
		return offsetA < offsetB ? -1 : offsetA > offsetB ? 1 : 0;
	}
	const ancA = getSelectionAncestors(nodeA).reverse();
	const ancB = getSelectionAncestors(nodeB).reverse();
	if (ancA[0] !== ancB[0]) return 0;

	let i = 0;
	while (i < ancA.length && i < ancB.length && ancA[i] === ancB[i]) {
		i++;
	}
	if (i === ancA.length) {
		const childB = ancB[i];
		const idxB = selectionChildIndex(childB);
		return offsetA <= idxB ? -1 : 1;
	}
	if (i === ancB.length) {
		const childA = ancA[i];
		const idxA = selectionChildIndex(childA);
		return idxA < offsetB ? -1 : 1;
	}
	return selectionChildIndex(ancA[i]) < selectionChildIndex(ancB[i]) ? -1 : 1;
}

export type VirtualSelectionType = 'None' | 'Caret' | 'Range';
export type VirtualSelectionDirection = 'none' | 'forward' | 'backward';

export class VirtualSelection {
	get [Symbol.toStringTag](): string {
		return 'Selection';
	}
	private _ranges: VirtualRange[] = [];
	private _direction: VirtualSelectionDirection = 'none';
	private _document: VirtualDocument | undefined;

	constructor(doc?: VirtualDocument) {
		this._document = doc;
	}

	get rangeCount(): number {
		return this._ranges.length;
	}

	get direction(): VirtualSelectionDirection {
		return this._ranges.length === 0 ? 'none' : this._direction;
	}

	get anchorNode(): VirtualNode | null {
		if (this._ranges.length === 0) return null;
		const range = this._ranges[0];
		return this._direction === 'backward'
			? range.endContainer
			: range.startContainer;
	}

	get anchorOffset(): number {
		if (this._ranges.length === 0) return 0;
		const range = this._ranges[0];
		return this._direction === 'backward' ? range.endOffset : range.startOffset;
	}

	get focusNode(): VirtualNode | null {
		if (this._ranges.length === 0) return null;
		const range = this._ranges[0];
		return this._direction === 'backward'
			? range.startContainer
			: range.endContainer;
	}

	get focusOffset(): number {
		if (this._ranges.length === 0) return 0;
		const range = this._ranges[0];
		return this._direction === 'backward' ? range.startOffset : range.endOffset;
	}

	get isCollapsed(): boolean {
		if (this._ranges.length === 0) return true;
		return this._ranges[0].collapsed;
	}

	get type(): VirtualSelectionType {
		if (this._ranges.length === 0) return 'None';
		return this._ranges[0].collapsed ? 'Caret' : 'Range';
	}

	getRangeAt(index: number): VirtualRange {
		const idx = Math.trunc(Number(index));
		if (!Number.isFinite(idx) || idx < 0 || idx >= this._ranges.length) {
			throw new VirtualDOMException(
				`Failed to execute 'getRangeAt' on 'Selection': ${idx} is not a valid index.`,
				'IndexSizeError',
			);
		}
		return this._ranges[idx];
	}

	addRange(range: VirtualRange): void {
		if (!(range instanceof VirtualRange)) {
			throw new TypeError(
				"Failed to execute 'addRange' on 'Selection': parameter 1 is not of type 'Range'.",
			);
		}
		if (this._ranges.length === 0) {
			this._ranges.push(range);
			this._direction = range.collapsed ? 'none' : 'forward';
		}
	}

	removeRange(range: VirtualRange): void {
		const idx = this._ranges.indexOf(range);
		if (idx === -1) {
			throw new VirtualDOMException(
				"Failed to execute 'removeRange' on 'Selection': The given range isn't in document.",
				'NotFoundError',
			);
		}
		this._ranges.splice(idx, 1);
		if (this._ranges.length === 0) {
			this._direction = 'none';
		}
	}

	removeAllRanges(): void {
		this._ranges.length = 0;
		this._direction = 'none';
	}

	empty(): void {
		this.removeAllRanges();
	}

	collapse(node: VirtualNode | null, offset = 0): void {
		if (node === null) {
			this.removeAllRanges();
			return;
		}
		const range = new VirtualRange(this._document);
		range.setStart(node, offset);
		range.setEnd(node, offset);
		this._ranges = [range];
		this._direction = 'none';
	}

	setPosition(node: VirtualNode | null, offset = 0): void {
		this.collapse(node, offset);
	}

	collapseToStart(): void {
		if (this._ranges.length === 0) {
			throw new VirtualDOMException(
				'There is no selection to collapse.',
				'InvalidStateError',
			);
		}
		const range = this._ranges[0];
		this.collapse(range.startContainer, range.startOffset);
	}

	collapseToEnd(): void {
		if (this._ranges.length === 0) {
			throw new VirtualDOMException(
				'There is no selection to collapse.',
				'InvalidStateError',
			);
		}
		const range = this._ranges[0];
		this.collapse(range.endContainer, range.endOffset);
	}

	extend(node: VirtualNode, offset = 0): void {
		if (this._ranges.length === 0) {
			throw new VirtualDOMException(
				'There is no selection to extend.',
				'InvalidStateError',
			);
		}
		const anchorNode = this.anchorNode!;
		const anchorOffset = this.anchorOffset;
		this.setBaseAndExtent(anchorNode, anchorOffset, node, offset);
	}

	setBaseAndExtent(
		anchorNode: VirtualNode,
		anchorOffset: number,
		focusNode: VirtualNode,
		focusOffset: number,
	): void {
		const range = new VirtualRange(this._document);
		const sameRoot =
			getSelectionRoot(anchorNode) === getSelectionRoot(focusNode);
		if (!sameRoot) {
			range.setStart(focusNode, focusOffset);
			range.setEnd(focusNode, focusOffset);
			this._ranges = [range];
			this._direction = 'none';
			return;
		}

		const cmp = compareSelectionPoints(
			anchorNode,
			anchorOffset,
			focusNode,
			focusOffset,
		);
		if (cmp <= 0) {
			range.setStart(anchorNode, anchorOffset);
			range.setEnd(focusNode, focusOffset);
			this._ranges = [range];
			this._direction = cmp === 0 ? 'none' : 'forward';
		} else {
			range.setStart(focusNode, focusOffset);
			range.setEnd(anchorNode, anchorOffset);
			this._ranges = [range];
			this._direction = 'backward';
		}
	}

	selectAllChildren(node: VirtualNode): void {
		const range = new VirtualRange(this._document);
		range.selectNodeContents(node);
		this._ranges = [range];
		this._direction = range.collapsed ? 'none' : 'forward';
	}

	containsNode(node: VirtualNode, allowPartialContainment = false): boolean {
		if (this._ranges.length === 0) return false;
		const range = this._ranges[0];
		if (getSelectionRoot(node) !== getSelectionRoot(range.startContainer)) {
			return false;
		}
		if (allowPartialContainment) {
			return range.intersectsNode(node);
		}
		const parent = node.parentNode;
		if (!parent) {
			return (
				range.startContainer === node &&
				range.startOffset === 0 &&
				range.endContainer === node &&
				range.endOffset === getSelectionNodeLength(node)
			);
		}
		const idx = selectionChildIndex(node);
		const startsBeforeOrAt =
			compareSelectionPoints(
				range.startContainer,
				range.startOffset,
				parent,
				idx,
			) <= 0;
		const endsAfterOrAt =
			compareSelectionPoints(
				range.endContainer,
				range.endOffset,
				parent,
				idx + 1,
			) >= 0;
		return startsBeforeOrAt && endsAfterOrAt;
	}

	deleteFromDocument(): void {
		if (this._ranges.length === 0) return;
		this._ranges[0].deleteContents();
	}

	getComposedRanges(): VirtualRange[] {
		return this._ranges.slice();
	}

	modify(
		alter = 'move',
		direction = 'forward',
		granularity = 'character',
	): void {
		if (this._ranges.length === 0) return;
		const fNode = this.focusNode;
		if (!(fNode instanceof VirtualText)) return;
		const len = fNode.data.length;
		let nextOffset = this.focusOffset;
		const step = direction === 'backward' || direction === 'left' ? -1 : 1;

		if (granularity === 'character') {
			nextOffset = Math.max(0, Math.min(len, nextOffset + step));
		} else if (granularity === 'word') {
			const isWsAt = (s: string, i: number): boolean => {
				const c = s.charCodeAt(i);
				if (c > 127) return /\s/.test(s[i]);
				return c === 32 || (c >= 9 && c <= 13);
			};
			if (step > 0) {
				while (nextOffset < len && isWsAt(fNode.data, nextOffset)) {
					nextOffset++;
				}
				while (nextOffset < len && !isWsAt(fNode.data, nextOffset)) {
					nextOffset++;
				}
			} else {
				while (nextOffset > 0 && isWsAt(fNode.data, nextOffset - 1)) {
					nextOffset--;
				}
				while (nextOffset > 0 && !isWsAt(fNode.data, nextOffset - 1)) {
					nextOffset--;
				}
			}
		} else if (granularity === 'line' || granularity === 'lineboundary') {
			nextOffset = step > 0 ? len : 0;
		}

		if (alter === 'extend') {
			this.extend(fNode, nextOffset);
		} else {
			this.collapse(fNode, nextOffset);
		}
	}

	toString(): string {
		if (this._ranges.length === 0) return '';
		return this._ranges[0].toString();
	}
}

// ---------------------------------------------------------------------------
// 6. VirtualReportingObserver, VirtualReport, VirtualReportBody
// ---------------------------------------------------------------------------

export class VirtualReportBody {
	get [Symbol.toStringTag](): string {
		return 'ReportBody';
	}
	private _fields: Record<string, unknown>;

	constructor(fields: Record<string, unknown> | null = {}) {
		this._fields = virtualStructuredClone(fields ?? {});
		for (const key in this._fields) {
			if (
				key !== 'toJSON' &&
				Object.prototype.hasOwnProperty.call(this._fields, key)
			) {
				Object.defineProperty(this, key, {
					value: this._fields[key],
					enumerable: true,
					configurable: true,
					writable: false,
				});
			}
		}
	}

	toJSON(): Record<string, unknown> {
		return virtualStructuredClone(this._fields);
	}
}

export class VirtualReport {
	get [Symbol.toStringTag](): string {
		return 'Report';
	}
	readonly type: string;
	readonly url: string;
	readonly body: VirtualReportBody | null;

	constructor(
		type: string,
		url: string,
		body: VirtualReportBody | Record<string, unknown> | null = null,
	) {
		this.type = String(type);
		this.url = String(url);
		if (body === null || body === undefined) {
			this.body = null;
		} else if (body instanceof VirtualReportBody) {
			this.body = body;
		} else {
			this.body = new VirtualReportBody(body);
		}
	}

	toJSON(): {
		type: string;
		url: string;
		body: Record<string, unknown> | null;
	} {
		return {
			type: this.type,
			url: this.url,
			body: this.body ? this.body.toJSON() : null,
		};
	}
}

export type VirtualReportingObserverCallback = (
	reports: VirtualReport[],
	observer: VirtualReportingObserver,
) => void;

export interface VirtualReportingObserverOptions {
	types?: string[];
	buffered?: boolean;
}

export class VirtualReportingHub {
	get [Symbol.toStringTag](): string {
		return 'ReportingHub';
	}
	private _observers = new Set<VirtualReportingObserver>();
	private _buffer: VirtualReport[] = [];
	private _maxBufferSize: number;

	constructor(maxBufferSize = 100) {
		const raw = Number(maxBufferSize);
		this._maxBufferSize = Number.isFinite(raw)
			? Math.max(0, Math.trunc(raw))
			: 100;
	}

	/** @internal */
	_register(observer: VirtualReportingObserver, buffered: boolean): void {
		this._observers.add(observer);
		if (buffered && this._buffer.length > 0) {
			for (let i = 0; i < this._buffer.length; i++) {
				observer._enqueue(this._buffer[i]);
			}
		}
	}

	/** @internal */
	_unregister(observer: VirtualReportingObserver): void {
		this._observers.delete(observer);
	}

	report(
		type: string,
		url: string,
		body: VirtualReportBody | Record<string, unknown> | null = null,
	): VirtualReport {
		const rep = new VirtualReport(type, url, body);
		this.emit(rep);
		return rep;
	}

	emit(report: VirtualReport): void {
		this._buffer.push(report);
		if (this._buffer.length > this._maxBufferSize) {
			this._buffer.splice(0, this._buffer.length - this._maxBufferSize);
		}
		for (const observer of this._observers) {
			observer._enqueue(report);
		}
	}

	clearBuffer(): void {
		this._buffer.length = 0;
	}
}

export class VirtualReportingObserver {
	get [Symbol.toStringTag](): string {
		return 'ReportingObserver';
	}
	private _callback: VirtualReportingObserverCallback;
	private _types: Set<string> | null;
	private _buffered: boolean;
	private _hub: VirtualReportingHub | null;
	private _queue: VirtualReport[] = [];
	private _scheduled = false;
	private _observing = false;

	constructor(
		callback: VirtualReportingObserverCallback,
		options: VirtualReportingObserverOptions | null = {},
		hub: VirtualReportingHub | null = null,
	) {
		if (typeof callback !== 'function') {
			throw new TypeError(
				"Failed to construct 'ReportingObserver': parameter 1 is not of type 'Function'.",
			);
		}
		const opts = options ?? {};
		this._callback = callback;
		const rawTypes = opts.types;
		this._types =
			Array.isArray(rawTypes) && rawTypes.length > 0
				? new Set(rawTypes.map((t) => String(t)))
				: null;
		this._buffered = Boolean(opts.buffered);
		this._hub = hub;
	}

	observe(): void {
		this._observing = true;
		if (this._hub) {
			this._hub._register(this, this._buffered);
		}
	}

	disconnect(): void {
		this._observing = false;
		if (this._hub) {
			this._hub._unregister(this);
		}
		this._queue.length = 0;
		this._scheduled = false;
	}

	takeRecords(): VirtualReport[] {
		const records = this._queue.slice();
		this._queue.length = 0;
		return records;
	}

	/** @internal */
	_enqueue(report: VirtualReport): void {
		if (!this._observing) return;
		if (this._types && !this._types.has(report.type)) return;
		this._queue.push(report);
		if (!this._scheduled) {
			this._scheduled = true;
			scheduleMicrotask(() => {
				this._scheduled = false;
				if (!this._observing || this._queue.length === 0) return;
				const batch = this.takeRecords();
				if (batch.length > 0) {
					this._callback(batch, this);
				}
			});
		}
	}
}

export function createReportingObserverClass(
	hub: VirtualReportingHub,
): typeof VirtualReportingObserver {
	return class ScopedReportingObserver extends VirtualReportingObserver {
		constructor(
			callback: VirtualReportingObserverCallback,
			options: VirtualReportingObserverOptions | null = {},
		) {
			super(callback, options, hub);
		}
	};
}

// ---------------------------------------------------------------------------
// 7. Geolocation, Notification, and Screen Wake Lock
// ---------------------------------------------------------------------------

export interface VirtualGeolocationCoordinatesInit {
	latitude: number;
	longitude: number;
	accuracy: number;
	altitude?: number | null;
	altitudeAccuracy?: number | null;
	heading?: number | null;
	speed?: number | null;
}

export class VirtualGeolocationCoordinates {
	get [Symbol.toStringTag](): string {
		return 'GeolocationCoordinates';
	}
	readonly latitude: number;
	readonly longitude: number;
	readonly altitude: number | null;
	readonly accuracy: number;
	readonly altitudeAccuracy: number | null;
	readonly heading: number | null;
	readonly speed: number | null;

	constructor(init: VirtualGeolocationCoordinatesInit) {
		if (!init || typeof init !== 'object') {
			throw new TypeError(
				"Failed to construct 'GeolocationCoordinates': parameter 1 is not of type 'GeolocationCoordinatesInit'.",
			);
		}
		this.latitude = Number(init.latitude);
		this.longitude = Number(init.longitude);
		this.accuracy = Number(init.accuracy);
		const altitude = init.altitude;
		const altitudeAccuracy = init.altitudeAccuracy;
		const heading = init.heading;
		const speed = init.speed;
		this.altitude =
			altitude !== undefined && altitude !== null ? Number(altitude) : null;
		this.altitudeAccuracy =
			altitudeAccuracy !== undefined && altitudeAccuracy !== null
				? Number(altitudeAccuracy)
				: null;
		this.heading =
			heading !== undefined && heading !== null ? Number(heading) : null;
		this.speed = speed !== undefined && speed !== null ? Number(speed) : null;
	}

	toJSON(): {
		latitude: number;
		longitude: number;
		altitude: number | null;
		accuracy: number;
		altitudeAccuracy: number | null;
		heading: number | null;
		speed: number | null;
	} {
		return {
			latitude: this.latitude,
			longitude: this.longitude,
			altitude: this.altitude,
			accuracy: this.accuracy,
			altitudeAccuracy: this.altitudeAccuracy,
			heading: this.heading,
			speed: this.speed,
		};
	}
}

export class VirtualGeolocationPosition {
	get [Symbol.toStringTag](): string {
		return 'GeolocationPosition';
	}
	readonly coords: VirtualGeolocationCoordinates;
	readonly timestamp: number;

	constructor(
		coords: VirtualGeolocationCoordinates | VirtualGeolocationCoordinatesInit,
		timestamp: number = Date.now(),
	) {
		this.coords =
			coords instanceof VirtualGeolocationCoordinates
				? coords
				: new VirtualGeolocationCoordinates(coords);
		this.timestamp = Number(timestamp);
	}

	toJSON(): {
		coords: ReturnType<VirtualGeolocationCoordinates['toJSON']>;
		timestamp: number;
	} {
		return {
			coords: this.coords.toJSON(),
			timestamp: this.timestamp,
		};
	}
}

export class VirtualGeolocationPositionError {
	get [Symbol.toStringTag](): string {
		return 'GeolocationPositionError';
	}
	static readonly PERMISSION_DENIED = 1 as const;
	static readonly POSITION_UNAVAILABLE = 2 as const;
	static readonly TIMEOUT = 3 as const;

	readonly PERMISSION_DENIED = 1 as const;
	readonly POSITION_UNAVAILABLE = 2 as const;
	readonly TIMEOUT = 3 as const;

	readonly code: 1 | 2 | 3;
	readonly message: string;

	constructor(code: 1 | 2 | 3, message = '') {
		this.code = code;
		this.message = String(message);
	}
}

export interface VirtualPositionOptions {
	enableHighAccuracy?: boolean;
	timeout?: number;
	maximumAge?: number;
}

export type VirtualPositionCallback = (
	position: VirtualGeolocationPosition,
) => void;
export type VirtualPositionErrorCallback = (
	error: VirtualGeolocationPositionError,
) => void;

export interface VirtualGeolocationConfig {
	permission?: 'granted' | 'denied';
	position?:
		VirtualGeolocationPosition | VirtualGeolocationCoordinatesInit | null;
}

interface WatchEntry {
	id: number;
	successCallback: VirtualPositionCallback;
	errorCallback?: VirtualPositionErrorCallback | null;
	options?: VirtualPositionOptions;
}

export class VirtualGeolocation {
	get [Symbol.toStringTag](): string {
		return 'Geolocation';
	}
	private _permission: 'granted' | 'denied';
	private _position: VirtualGeolocationPosition | null;
	private _nextWatchId = 1;
	private _watches = new Map<number, WatchEntry>();

	constructor(config: VirtualGeolocationConfig | null = {}) {
		const cfg = config ?? {};
		this._permission = cfg.permission ?? 'denied';
		if (cfg.position instanceof VirtualGeolocationPosition) {
			this._position = cfg.position;
		} else if (cfg.position) {
			this._position = new VirtualGeolocationPosition(cfg.position);
		} else {
			this._position = null;
		}
	}

	/** Configure virtual permission for isolated realm testing. */
	setPermission(permission: 'granted' | 'denied'): void {
		this._permission = permission;
	}

	/** Update virtual position and notify active watchPosition listeners. */
	setPosition(
		position:
			VirtualGeolocationPosition | VirtualGeolocationCoordinatesInit | null,
	): void {
		if (position === null) {
			this._position = null;
			return;
		}
		const pos =
			position instanceof VirtualGeolocationPosition
				? position
				: new VirtualGeolocationPosition(position);
		this._position = pos;
		if (this._permission !== 'granted') return;
		for (const entry of this._watches.values()) {
			scheduleMicrotask(() => {
				if (this._watches.has(entry.id)) {
					entry.successCallback(pos);
				}
			});
		}
	}

	getCurrentPosition(
		successCallback: VirtualPositionCallback,
		errorCallback?: VirtualPositionErrorCallback | null,
		options?: VirtualPositionOptions,
	): void {
		if (typeof successCallback !== 'function') {
			throw new TypeError(
				"Failed to execute 'getCurrentPosition' on 'Geolocation': parameter 1 is not of type 'Function'.",
			);
		}
		this._deliverOnce(successCallback, errorCallback, options);
	}

	watchPosition(
		successCallback: VirtualPositionCallback,
		errorCallback?: VirtualPositionErrorCallback | null,
		options?: VirtualPositionOptions,
	): number {
		if (typeof successCallback !== 'function') {
			throw new TypeError(
				"Failed to execute 'watchPosition' on 'Geolocation': parameter 1 is not of type 'Function'.",
			);
		}
		const id = this._nextWatchId++;
		this._watches.set(id, {
			id,
			successCallback,
			errorCallback,
			options,
		});
		scheduleMicrotask(() => {
			if (!this._watches.has(id)) return;
			this._deliverNow(successCallback, errorCallback, options);
		});
		return id;
	}

	clearWatch(watchId: number): void {
		this._watches.delete(Math.trunc(Number(watchId)));
	}

	private _deliverOnce(
		successCallback: VirtualPositionCallback,
		errorCallback?: VirtualPositionErrorCallback | null,
		options?: VirtualPositionOptions,
	): void {
		scheduleMicrotask(() => {
			this._deliverNow(successCallback, errorCallback, options);
		});
	}

	private _deliverNow(
		successCallback: VirtualPositionCallback,
		errorCallback?: VirtualPositionErrorCallback | null,
		options?: VirtualPositionOptions,
	): void {
		const invokeError = (err: VirtualGeolocationPositionError): void => {
			if (typeof errorCallback !== 'function') return;
			try {
				errorCallback(err);
			} catch {
				// Prevent a throwing guest geolocation error callback (e.g.
				// speedtest.net's requestWebLocation) from crashing the worker
				// microtask queue.
			}
		};
		if (this._permission !== 'granted') {
			invokeError(
				new VirtualGeolocationPositionError(
					VirtualGeolocationPositionError.PERMISSION_DENIED,
					'User denied Geolocation.',
				),
			);
			return;
		}
		if (options?.timeout === 0 && !this._position) {
			invokeError(
				new VirtualGeolocationPositionError(
					VirtualGeolocationPositionError.TIMEOUT,
					'Geolocation request timed out.',
				),
			);
			return;
		}
		if (!this._position) {
			invokeError(
				new VirtualGeolocationPositionError(
					VirtualGeolocationPositionError.POSITION_UNAVAILABLE,
					'Position unavailable.',
				),
			);
			return;
		}
		try {
			successCallback(this._position);
		} catch {
			// Isolate throwing guest geolocation success callbacks from the
			// microtask queue.
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualNotification
// ---------------------------------------------------------------------------

export type VirtualNotificationPermission = 'default' | 'denied' | 'granted';
export type VirtualNotificationDirection = 'auto' | 'ltr' | 'rtl';

export interface VirtualNotificationAction {
	action: string;
	title: string;
	icon?: string;
}

export interface VirtualNotificationOptions {
	dir?: VirtualNotificationDirection;
	lang?: string;
	body?: string;
	navigate?: string;
	tag?: string;
	image?: string;
	icon?: string;
	badge?: string;
	vibrate?: number | number[];
	timestamp?: number;
	renotify?: boolean;
	silent?: boolean | null;
	requireInteraction?: boolean;
	data?: unknown;
	actions?: VirtualNotificationAction[];
}

const EMPTY_FROZEN_ARRAY: readonly number[] = Object.freeze([]);

export class VirtualNotification extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'Notification';
	}
	static permission: VirtualNotificationPermission = 'default';
	static readonly maxActions = 2;

	static requestPermission(
		deprecatedCallback?: (permission: VirtualNotificationPermission) => void,
	): Promise<VirtualNotificationPermission> {
		const perm = this.permission;
		const promise = Promise.resolve(perm);
		if (typeof deprecatedCallback === 'function') {
			promise.then((p) => deprecatedCallback(p));
		}
		return promise;
	}

	readonly title: string;
	readonly dir: VirtualNotificationDirection;
	readonly lang: string;
	readonly body: string;
	readonly navigate: string;
	readonly tag: string;
	readonly image: string;
	readonly icon: string;
	readonly badge: string;
	readonly vibrate: readonly number[];
	readonly timestamp: number;
	readonly renotify: boolean;
	readonly silent: boolean | null;
	readonly requireInteraction: boolean;
	readonly data: unknown;
	readonly actions: readonly VirtualNotificationAction[];

	private _closed = false;
	private _onclick = new EventHandlerSlot<VirtualEvent>();
	private _onclose = new EventHandlerSlot<VirtualEvent>();
	private _onerror = new EventHandlerSlot<VirtualEvent>();
	private _onshow = new EventHandlerSlot<VirtualEvent>();

	constructor(title: string, options: VirtualNotificationOptions | null = {}) {
		super();
		if (arguments.length < 1) {
			throw new TypeError(
				"Failed to construct 'Notification': 1 argument required, but only 0 present.",
			);
		}
		const opts = options ?? {};
		this.title = String(title);
		const dir = opts.dir;
		const lang = opts.lang;
		const body = opts.body;
		const navigate = opts.navigate;
		const tag = opts.tag;
		const image = opts.image;
		const icon = opts.icon;
		const badge = opts.badge;
		const silent = opts.silent;
		const rawVibrate = opts.vibrate;
		const timestamp = opts.timestamp;
		const renotify = opts.renotify;
		const requireInteraction = opts.requireInteraction;
		const data = opts.data;
		const actions = opts.actions;
		this.dir = dir === 'ltr' || dir === 'rtl' ? dir : 'auto';
		this.lang = lang !== undefined ? String(lang) : '';
		this.body = body !== undefined ? String(body) : '';
		this.navigate = navigate !== undefined ? String(navigate) : '';
		this.tag = tag !== undefined ? String(tag) : '';
		this.image = image !== undefined ? String(image) : '';
		this.icon = icon !== undefined ? String(icon) : '';
		this.badge = badge !== undefined ? String(badge) : '';
		this.silent =
			silent === undefined || silent === null ? null : Boolean(silent);
		if (rawVibrate !== undefined && this.silent === true) {
			throw new TypeError(
				"Failed to construct 'Notification': Silent notifications must not specify vibration patterns.",
			);
		}
		if (Array.isArray(rawVibrate)) {
			const vLen = rawVibrate.length;
			const pattern: number[] = new Array(vLen);
			for (let i = 0; i < vLen; i++) {
				const n = Number(rawVibrate[i]);
				pattern[i] = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
			}
			this.vibrate = Object.freeze(pattern);
		} else if (typeof rawVibrate === 'number') {
			this.vibrate = Object.freeze([
				Number.isFinite(rawVibrate) && rawVibrate > 0
					? Math.trunc(rawVibrate)
					: 0,
			]);
		} else {
			this.vibrate = EMPTY_FROZEN_ARRAY;
		}
		this.timestamp = timestamp !== undefined ? Number(timestamp) : Date.now();
		this.renotify = Boolean(renotify);
		if (this.renotify && this.tag === '') {
			throw new TypeError(
				"Failed to construct 'Notification': Notifications which set the renotify flag must specify a non-empty tag.",
			);
		}
		this.requireInteraction = Boolean(requireInteraction);
		this.data = data !== undefined ? virtualStructuredClone(data) : null;
		let frozenActions: VirtualNotificationAction[];
		if (Array.isArray(actions)) {
			const n = Math.min(actions.length, VirtualNotification.maxActions);
			frozenActions = new Array<VirtualNotificationAction>(n);
			for (let i = 0; i < n; i++) {
				const a = actions[i];
				const obj: VirtualNotificationAction = {
					action: String(a.action),
					title: String(a.title),
				};
				if (a.icon !== undefined) obj.icon = String(a.icon);
				frozenActions[i] = Object.freeze(obj);
			}
		} else {
			frozenActions = [];
		}
		this.actions = Object.freeze(frozenActions);

		const ctor = this.constructor as typeof VirtualNotification;
		scheduleMicrotask(() => {
			if (this._closed) return;
			if (ctor.permission === 'granted') {
				this.dispatchEvent(new VirtualEvent('show'));
			} else {
				this.dispatchEvent(new VirtualEvent('error'));
			}
		});
	}

	get onclick(): EventHandlerFn<VirtualEvent> {
		return this._onclick.get();
	}
	set onclick(fn: EventHandlerFn<VirtualEvent>) {
		this._onclick.set(this, 'click', fn);
	}

	get onclose(): EventHandlerFn<VirtualEvent> {
		return this._onclose.get();
	}
	set onclose(fn: EventHandlerFn<VirtualEvent>) {
		this._onclose.set(this, 'close', fn);
	}

	get onerror(): EventHandlerFn<VirtualEvent> {
		return this._onerror.get();
	}
	set onerror(fn: EventHandlerFn<VirtualEvent>) {
		this._onerror.set(this, 'error', fn);
	}

	get onshow(): EventHandlerFn<VirtualEvent> {
		return this._onshow.get();
	}
	set onshow(fn: EventHandlerFn<VirtualEvent>) {
		this._onshow.set(this, 'show', fn);
	}

	close(): void {
		if (this._closed) return;
		this._closed = true;
		this.dispatchEvent(new VirtualEvent('close'));
	}
}

export function createNotificationClass(
	initialPermission: VirtualNotificationPermission = 'default',
): typeof VirtualNotification {
	class ScopedNotification extends VirtualNotification {
		static override permission: VirtualNotificationPermission =
			initialPermission;
	}
	return ScopedNotification;
}

// ---------------------------------------------------------------------------
// VirtualWakeLock & VirtualWakeLockSentinel
// ---------------------------------------------------------------------------

export type VirtualWakeLockType = 'screen';

export class VirtualWakeLockSentinel extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'WakeLockSentinel';
	}
	readonly type: VirtualWakeLockType;
	private _released = false;
	private _onrelease = new EventHandlerSlot<VirtualEvent>();
	private _onReleaseHook: (() => void) | null;

	/** @internal */
	constructor(
		type: VirtualWakeLockType = 'screen',
		onReleaseHook: (() => void) | null = null,
	) {
		super();
		this.type = type;
		this._onReleaseHook = onReleaseHook;
	}

	get released(): boolean {
		return this._released;
	}

	get onrelease(): EventHandlerFn<VirtualEvent> {
		return this._onrelease.get();
	}
	set onrelease(fn: EventHandlerFn<VirtualEvent>) {
		this._onrelease.set(this, 'release', fn);
	}

	async release(): Promise<void> {
		if (this._released) return;
		this._released = true;
		this._onReleaseHook?.();
		this._onReleaseHook = null;
		this.dispatchEvent(new VirtualEvent('release'));
	}
}

export interface VirtualWakeLockConfig {
	allowed?: boolean;
}

export class VirtualWakeLock {
	get [Symbol.toStringTag](): string {
		return 'WakeLock';
	}
	private _allowed: boolean;
	private _active = new Set<VirtualWakeLockSentinel>();

	constructor(config: VirtualWakeLockConfig | null = {}) {
		this._allowed = Boolean((config ?? {}).allowed ?? true);
	}

	setAllowed(allowed: boolean): void {
		this._allowed = Boolean(allowed);
	}

	async request(
		type: VirtualWakeLockType = 'screen',
	): Promise<VirtualWakeLockSentinel> {
		const lockType = String(type);
		if (lockType !== 'screen') {
			throw new TypeError(
				`Failed to execute 'request' on 'WakeLock': The provided value '${lockType}' is not a valid enum value of type WakeLockType.`,
			);
		}
		if (!this._allowed) {
			throw new VirtualDOMException(
				'The requesting page is not visible.',
				'NotAllowedError',
			);
		}
		const sentinel = new VirtualWakeLockSentinel('screen', () => {
			this._active.delete(sentinel);
		});
		this._active.add(sentinel);
		return sentinel;
	}

	/** Release all active sentinels (for example on virtual visibilitychange). */
	async releaseAll(): Promise<void> {
		if (this._active.size === 0) return;
		for (const sentinel of this._active) {
			try {
				await sentinel.release();
			} catch {
				// Ignore sentinel release errors so remaining wake locks are released.
			}
		}
	}

	get activeCount(): number {
		return this._active.size;
	}
}
