// Converts core.wasm's compact UTF-16 stretch map (`FLAG_APART`, produced by
// rust/rwjs/src/positions.rs) into a standard SourceMap v3 JSON object and
// optional inline `//# sourceMappingURL=data:...` comment.

const B64_STR =
	'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_CODES = new Uint8Array(64);
const B64_DEC = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
	const c = B64_STR.charCodeAt(i);
	B64_CODES[i] = c;
	B64_DEC[c] = i;
}

export interface SourceMapV3 {
	version: 3;
	file?: string;
	sourceRoot?: string;
	sources: string[];
	sourcesContent?: string[];
	names: string[];
	mappings: string;
}

interface StretchMap {
	at: number;
	past: number;
	stands: number;
	outs: number[];
	srcs: number[];
	texts: Uint8Array;
	runCount: number;
	srcLines: number[];
}

function computeLineStarts(text: string): number[] {
	const starts = [0];
	const len = text.length;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code > 13 && code < 0x2028) continue;
		if (code === 10) {
			starts.push(i + 1);
		} else if (code === 13) {
			if (i + 1 < len && text.charCodeAt(i + 1) === 10) i++;
			starts.push(i + 1);
		} else if (code === 0x2028 || code === 0x2029) {
			starts.push(i + 1);
		}
	}
	return starts;
}

function lastAtMost(list: number[], value: number): number {
	let low = 0;
	let high = list.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (list[mid]! <= value) low = mid;
		else high = mid - 1;
	}
	return low;
}

function decodeApartMap(apart: string, original: string): StretchMap {
	let i = 0;
	const end = apart.length;
	const next = () => {
		let value = 0;
		let shift = 0;
		let digit: number;
		do {
			digit = B64_DEC[apart.charCodeAt(i++)]!;
			value += (digit & 31) * (1 << shift);
			shift += 5;
		} while (digit & 32);
		return value;
	};
	const past = next();
	const at = next();
	const stands = next();
	const lineCount = next();
	let srcLines: number[];
	if (lineCount > 0) {
		srcLines = new Array<number>(lineCount);
		srcLines[0] = 0;
		for (let line = 1; line < lineCount; line++) {
			srcLines[line] = srcLines[line - 1]! + next();
		}
	} else {
		srcLines = computeLineStarts(original);
	}
	const outs: number[] = [];
	const srcs: number[] = [];
	const textFlags: number[] = [];
	let out = 0;
	let ended = 0;
	while (i < end) {
		const length = next();
		const packed = next();
		const isText = packed & 1;
		const delta = Math.floor(packed / 2);
		const src = ended + (delta & 1 ? -(delta + 1) / 2 : delta / 2);
		outs.push(out);
		srcs.push(src);
		textFlags.push(isText);
		out += length;
		ended = isText ? src : src + length;
	}
	return {
		at,
		past,
		stands,
		outs,
		srcs,
		texts: Uint8Array.from(textFlags),
		runCount: outs.length,
		srcLines,
	};
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

// Reusable scratch buffer for VLQ ASCII mappings (avoids per-segment string
// concatenation and rope flattening on large multi-line files).
let vlqBuf = new Uint8Array(64 * 1024);

function ensureVlqRoom(pos: number, need: number): Uint8Array<ArrayBuffer> {
	if (pos + need <= vlqBuf.length) return vlqBuf;
	let nextLen = vlqBuf.length * 2;
	while (nextLen < pos + need) nextLen *= 2;
	const grown = new Uint8Array(nextLen);
	grown.set(vlqBuf.subarray(0, pos));
	vlqBuf = grown;
	return vlqBuf;
}

function writeSignedVlq(buf: Uint8Array, pos: number, value: number): number {
	let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
	do {
		let digit = vlq & 31;
		vlq >>>= 5;
		if (vlq > 0) digit |= 32;
		buf[pos++] = B64_CODES[digit]!;
	} while (vlq > 0);
	return pos;
}

/**
 * Builds a SourceMap v3 object mapping every generated line start and every
 * edit-stretch boundary in `generated` back to its UTF-16 line/column in
 * `original` using a single O(N) two-pointer merge.
 */
export function buildSourceMapV3(
	original: string,
	generated: string,
	apartMap: string,
	options: {
		file?: string;
		sourceRoot?: string;
		sourceFile?: string;
		includeSourcesContent?: boolean;
	} = {},
): SourceMapV3 {
	const map = decodeApartMap(apartMap, original);
	const genLines = computeLineStarts(generated);
	const genLineCount = genLines.length;
	const genLen = generated.length;
	const origLen = original.length;
	const fillLen = map.past - map.at;
	const { outs, srcs, texts, runCount, srcLines } = map;
	const srcLineCount = srcLines.length;

	// Build a single sorted stream of (genOffset) by merging genLines[] and
	// shifted outs[] (plus fill boundaries when fillLen > 0) in O(N) time.
	let buf = vlqBuf;
	let bufPos = 0;
	let prevGenLine = 0;
	let prevGenCol = 0;
	let prevSrcLine = 0;
	let prevSrcCol = 0;
	let lineHasSegment = false;
	let lastEmitted = -1;

	let lineIdx = 0;
	let runIdx = 0;
	let activeRun = 0;
	let srcLineCursor = 0;

	const emitPoint = (genOffset: number) => {
		if (genOffset === lastEmitted || genOffset > genLen) return;
		lastEmitted = genOffset;

		// Advance generated line cursor in O(1) amortized.
		while (lineIdx + 1 < genLineCount && genLines[lineIdx + 1]! <= genOffset) {
			lineIdx++;
		}
		const genLine = lineIdx;
		const genCol = genOffset - genLines[genLine]!;

		// Compute source offset in O(1) amortized using activeRun cursor.
		let srcOffset: number;
		if (fillLen > 0 && genOffset >= map.at && genOffset < map.past) {
			srcOffset = map.stands;
		} else {
			const adjusted = genOffset >= map.past ? genOffset - fillLen : genOffset;
			if (runCount === 0) {
				srcOffset = 0;
			} else {
				while (activeRun + 1 < runCount && outs[activeRun + 1]! <= adjusted) {
					activeRun++;
				}
				srcOffset = texts[activeRun]
					? srcs[activeRun]!
					: srcs[activeRun]! + (adjusted - outs[activeRun]!);
			}
		}
		if (srcOffset < 0) srcOffset = 0;
		else if (srcOffset > origLen) srcOffset = origLen;

		// O(1) fast path for monotonic source lines, binary search fallback.
		if (
			srcOffset < srcLines[srcLineCursor]! ||
			(srcLineCursor + 1 < srcLineCount &&
				srcOffset >= srcLines[srcLineCursor + 1]!)
		) {
			if (
				srcLineCursor + 1 < srcLineCount &&
				srcOffset >= srcLines[srcLineCursor + 1]! &&
				(srcLineCursor + 2 >= srcLineCount ||
					srcOffset < srcLines[srcLineCursor + 2]!)
			) {
				srcLineCursor++;
			} else {
				srcLineCursor = lastAtMost(srcLines, srcOffset);
			}
		}
		const srcLine = srcLineCursor;
		const srcCol = srcOffset - srcLines[srcLine]!;

		const semicolons = genLine - prevGenLine;
		buf = ensureVlqRoom(bufPos, semicolons + 32);
		for (let s = 0; s < semicolons; s++) {
			buf[bufPos++] = 59; // ';'
		}
		if (semicolons > 0) {
			prevGenLine = genLine;
			prevGenCol = 0;
			lineHasSegment = false;
		}
		if (lineHasSegment) buf[bufPos++] = 44; // ','

		bufPos = writeSignedVlq(buf, bufPos, genCol - prevGenCol);
		bufPos = writeSignedVlq(buf, bufPos, 0);
		bufPos = writeSignedVlq(buf, bufPos, srcLine - prevSrcLine);
		bufPos = writeSignedVlq(buf, bufPos, srcCol - prevSrcCol);

		prevGenCol = genCol;
		prevSrcLine = srcLine;
		prevSrcCol = srcCol;
		lineHasSegment = true;
	};

	let genLineScan = 0;
	let fillAtPending = fillLen > 0;
	let fillPastPending = fillLen > 0 && map.past < genLen;

	while (
		genLineScan < genLineCount ||
		runIdx < runCount ||
		fillAtPending ||
		fillPastPending
	) {
		let nextOff = genLen + 1;
		let pick = 0; // 1=genLine, 2=run, 3=fillAt, 4=fillPast
		if (genLineScan < genLineCount) {
			nextOff = genLines[genLineScan]!;
			pick = 1;
		}
		if (runIdx < runCount) {
			const raw = outs[runIdx]!;
			const pos = raw >= map.at ? raw + fillLen : raw;
			if (pos < nextOff) {
				nextOff = pos;
				pick = 2;
			}
		}
		if (fillAtPending && map.at < nextOff) {
			nextOff = map.at;
			pick = 3;
		}
		if (fillPastPending && map.past < nextOff) {
			nextOff = map.past;
			pick = 4;
		}
		if (pick === 0) break;
		if (pick === 1) genLineScan++;
		else if (pick === 2) runIdx++;
		else if (pick === 3) fillAtPending = false;
		else fillPastPending = false;
		emitPoint(nextOff);
	}

	const mappings = utf8Decoder.decode(buf.subarray(0, bufPos));

	const result: SourceMapV3 = {
		version: 3,
		sources: [options.sourceFile || 'input.js'],
		names: [],
		mappings,
	};
	if (options.file) result.file = options.file;
	if (options.sourceRoot !== undefined) result.sourceRoot = options.sourceRoot;
	if (options.includeSourcesContent !== false) {
		result.sourcesContent = [original];
	}
	return result;
}

type Uint8WithToBase64 = Uint8Array & { toBase64?: () => string };

function bytesToBase64(bytes: Uint8Array): string {
	// Native C++ Uint8Array.prototype.toBase64 (Chrome 140+, Firefox 133+, Node 22+)
	const withNative = bytes as Uint8WithToBase64;
	if (typeof withNative.toBase64 === 'function') {
		return withNative.toBase64();
	}
	// Node Buffer fast path when running in Node without toBase64
	const maybeBuffer = (
		globalThis as {
			Buffer?: {
				from(
					buf: ArrayBufferLike,
					offset: number,
					len: number,
				): { toString(enc: 'base64'): string };
			};
		}
	).Buffer;
	if (maybeBuffer) {
		return maybeBuffer
			.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
			.toString('base64');
	}
	// Browser/Worker lookup-table fallback
	const len = bytes.length;
	if (len === 0) return '';
	const rem = len % 3;
	const main = len - rem;
	const outLen = (main / 3) * 4 + (rem === 0 ? 0 : 4);
	const out = new Uint8Array(outLen);
	let j = 0;
	for (let i = 0; i < main; i += 3) {
		const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
		out[j++] = B64_CODES[(n >> 18) & 63];
		out[j++] = B64_CODES[(n >> 12) & 63];
		out[j++] = B64_CODES[(n >> 6) & 63];
		out[j++] = B64_CODES[n & 63];
	}
	if (rem === 1) {
		const n = bytes[main];
		out[j++] = B64_CODES[n >> 2];
		out[j++] = B64_CODES[(n << 4) & 63];
		out[j++] = 61;
		out[j] = 61;
	} else if (rem === 2) {
		const n = (bytes[main] << 8) | bytes[main + 1];
		out[j++] = B64_CODES[n >> 10];
		out[j++] = B64_CODES[(n >> 4) & 63];
		out[j++] = B64_CODES[(n << 2) & 63];
		out[j] = 61;
	}
	if (!latin1Decoder) latin1Decoder = new globalThis.TextDecoder('latin1');
	return latin1Decoder.decode(out);
}

let latin1Decoder: TextDecoder | null = null;

export function inlineSourceMapComment(map: SourceMapV3): string {
	const json = JSON.stringify(map);
	const b64 = bytesToBase64(utf8Encoder.encode(json));
	return `\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${b64}`;
}
