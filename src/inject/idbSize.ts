// What an IndexedDB database takes in Chrome's quota, as near as a page can
// tell from its values (StorageEstimate module). Measured in Chrome 152 with
// an on-disk profile: a database counts 592 bytes, an object store 352 more,
// and a record about 210 bytes past its value, which counts its serialized
// size; a value of more than 64 KiB is kept compressed with snappy (a
// megabyte of zeros: 50,929 bytes; of random bytes: 1,050,221). An
// off-the-record profile counts in pages instead, which no estimate here
// follows.

// (the figures are ./idbSizeParts.ts's; this file is a deferred part of
// the document bundle, ../dom/deferred.ts, at a realm's first estimate, and
// its top level reads no global)
import { RECORD_BYTES } from './idbSizeParts';

/** values serialized to more than this are compressed */
const COMPRESS_OVER = 64 * 1024;
/** how deep the sizing walks into a value */
const DEPTH = 8;
/** the most bytes of one value read to estimate its compression; the rest is scaled */
const SCAN_BYTES = 4 * 1024 * 1024;
/** shared empty argument list for Reflect.apply */
const EMPTY: [] = [];
/** lazily allocated 16 KiB hash table reused across snappySize calls */
let snappyTable: Uint16Array | null = null;

/** the bytes of a part of a value: a view of binary data, or a string's code units */
type Bytes = { length: number; at(index: number): number };
type Part = Bytes | Uint8Array;

/** the size of a varint holding `value` */
function varint(value: number): number {
	let size = 1;
	while (value >= 0x80) {
		value = Math.floor(value / 0x80);
		size++;
	}
	return size;
}

/** a snappy literal of `length` bytes: its tag, its length and the bytes */
function literal(length: number): number {
	if (length <= 0) return 0;
	return (
		length + (length <= 60 ? 1 : length < 0x100 ? 2 : length < 0x10000 ? 3 : 4)
	);
}

/** a snappy copy of `length` bytes from `offset` back */
function copy(offset: number, length: number): number {
	let size = 0;
	while (length >= 68) {
		size += 3;
		length -= 64;
	}
	if (length > 64) {
		size += 3;
		length -= 60;
	}
	return size + (length < 12 && offset < 2048 ? 2 : 3);
}

function snappySizeUint8(view: Uint8Array, len: number): number {
	const table = (snappyTable ??= new Uint16Array(16384));
	let total = varint(len);
	for (let start = 0; start < len; start += 0x10000) {
		const end = Math.min(len, start + 0x10000);
		const length = end - start;
		if (length < 15) {
			total += literal(length);
			continue;
		}
		table.fill(0);
		const limit = end - 15;
		let emitted = start;
		let ip = start + 1;
		let next =
			Math.imul(
				view[ip] |
					(view[ip + 1] << 8) |
					(view[ip + 2] << 16) |
					(view[ip + 3] << 24),
				0x1e35a7bd,
			) >>> 18;
		outer: for (;;) {
			let skip = 32;
			let nextIp = ip;
			let candidate: number;
			do {
				ip = nextIp;
				const current = next;
				nextIp = ip + (skip++ >> 5);
				if (nextIp > limit) break outer;
				next =
					Math.imul(
						view[nextIp] |
							(view[nextIp + 1] << 8) |
							(view[nextIp + 2] << 16) |
							(view[nextIp + 3] << 24),
						0x1e35a7bd,
					) >>> 18;
				candidate = start + table[current];
				table[current] = ip - start;
			} while (
				(view[ip] |
					(view[ip + 1] << 8) |
					(view[ip + 2] << 16) |
					(view[ip + 3] << 24)) !==
				(view[candidate] |
					(view[candidate + 1] << 8) |
					(view[candidate + 2] << 16) |
					(view[candidate + 3] << 24))
			);
			total += literal(ip - emitted);
			for (;;) {
				const base = ip;
				let matched = 4;
				while (
					ip + matched < end &&
					view[candidate + matched] === view[ip + matched]
				)
					matched++;
				ip += matched;
				total += copy(base - candidate, matched);
				emitted = ip;
				if (ip >= limit) break outer;
				table[
					Math.imul(
						view[ip - 1] |
							(view[ip] << 8) |
							(view[ip + 1] << 16) |
							(view[ip + 2] << 24),
						0x1e35a7bd,
					) >>> 18
				] = ip - 1 - start;
				const word =
					view[ip] |
					(view[ip + 1] << 8) |
					(view[ip + 2] << 16) |
					(view[ip + 3] << 24);
				const current = Math.imul(word, 0x1e35a7bd) >>> 18;
				candidate = start + table[current];
				table[current] = ip - start;
				if (
					word !==
					(view[candidate] |
						(view[candidate + 1] << 8) |
						(view[candidate + 2] << 16) |
						(view[candidate + 3] << 24))
				) {
					ip++;
					next =
						Math.imul(
							view[ip] |
								(view[ip + 1] << 8) |
								(view[ip + 2] << 16) |
								(view[ip + 3] << 24),
							0x1e35a7bd,
						) >>> 18;
					break;
				}
			}
		}
		total += literal(end - emitted);
	}
	return total;
}

/**
 * The size snappy compresses `bytes` to, by its algorithm (64 KiB blocks, a
 * 4-byte hash of each position, the skip that speeds through what does not
 * match), without making the output
 */
export function snappySize(bytes: Part): number {
	if (bytes instanceof Uint8Array) return snappySizeUint8(bytes, bytes.length);
	const load = (at: number) =>
		bytes.at(at) |
		(bytes.at(at + 1) << 8) |
		(bytes.at(at + 2) << 16) |
		(bytes.at(at + 3) << 24);
	const hash = (value: number) => Math.imul(value, 0x1e35a7bd) >>> 18;
	const table = (snappyTable ??= new Uint16Array(16384));
	let total = varint(bytes.length);
	for (let start = 0; start < bytes.length; start += 0x10000) {
		const end = Math.min(bytes.length, start + 0x10000);
		const length = end - start;
		if (length < 15) {
			total += literal(length);
			continue;
		}
		table.fill(0);
		const limit = end - 15;
		let emitted = start;
		let ip = start + 1;
		let next = hash(load(ip));
		outer: for (;;) {
			let skip = 32;
			let nextIp = ip;
			let candidate: number;
			do {
				ip = nextIp;
				const current = next;
				nextIp = ip + (skip++ >> 5);
				if (nextIp > limit) break outer;
				next = hash(load(nextIp));
				candidate = start + table[current];
				table[current] = ip - start;
			} while (load(ip) !== load(candidate));
			total += literal(ip - emitted);
			for (;;) {
				const base = ip;
				let matched = 4;
				while (
					ip + matched < end &&
					bytes.at(candidate + matched) === bytes.at(ip + matched)
				)
					matched++;
				ip += matched;
				total += copy(base - candidate, matched);
				emitted = ip;
				if (ip >= limit) break outer;
				table[hash(load(ip - 1))] = ip - 1 - start;
				const word = load(ip);
				const current = hash(word);
				candidate = start + table[current];
				table[current] = ip - start;
				if (word !== load(candidate)) {
					ip++;
					next = hash(load(ip));
					break;
				}
			}
		}
		total += literal(end - emitted);
	}
	return total;
}

/** a part's compressed size, reading at most SCAN_BYTES of it */
function compressed(bytes: Part): number {
	if (bytes instanceof Uint8Array) {
		if (bytes.length <= SCAN_BYTES) return snappySizeUint8(bytes, bytes.length);
		const head = snappySizeUint8(bytes, SCAN_BYTES);
		return Math.round((head / SCAN_BYTES) * bytes.length);
	}
	if (bytes.length <= SCAN_BYTES) return snappySize(bytes);
	const head = snappySize({ length: SCAN_BYTES, at: bytes.at });
	return Math.round((head / SCAN_BYTES) * bytes.length);
}

/**
 * A value as V8 serializes it, roughly: its size, and the parts of it that
 * are long runs of bytes (binary data, strings), which compression can
 * shrink. Told apart by their tags: a value read in a frame's realm is of
 * that realm's classes.
 */
function measure(
	value: unknown,
	parts: Part[] | null,
	seen: Set<object> | null,
	depth: number,
	tagOf: typeof Object.prototype.toString,
): number {
	switch (typeof value) {
		case 'string': {
			let wide = false;
			for (let i = 0; i < value.length && !wide; i++)
				wide = value.charCodeAt(i) > 0xff;
			const length = wide ? value.length * 2 : value.length;
			if (parts && length > 256) {
				const buf = new Uint8Array(Math.min(length, SCAN_BYTES));
				if (wide) {
					const chars = buf.length >> 1;
					for (let i = 0; i < chars; i++) {
						const code = value.charCodeAt(i);
						buf[i * 2] = code & 0xff;
						buf[i * 2 + 1] = (code >> 8) & 0xff;
					}
					if ((buf.length & 1) === 1) {
						buf[buf.length - 1] = value.charCodeAt(chars) & 0xff;
					}
				} else {
					for (let i = 0; i < buf.length; i++) {
						buf[i] = value.charCodeAt(i) & 0xff;
					}
				}
				if (length <= SCAN_BYTES) parts.push(buf);
				else {
					parts.push({
						length,
						at: (index) =>
							index < buf.length
								? buf[index]
								: wide
									? (value.charCodeAt(index >> 1) >> ((index & 1) * 8)) & 0xff
									: value.charCodeAt(index) & 0xff,
					});
				}
			}
			return 1 + varint(length) + length;
		}
		case 'number':
			return Number.isInteger(value) && Math.abs(value) < 2 ** 30
				? 1 + varint(Math.abs(value) * 2)
				: 9;
		case 'bigint':
			return 10;
		case 'boolean':
		case 'undefined':
			return 1;
		case 'object':
			break;
		default:
			return 0;
	}
	if (value === null) return 1;
	seen ??= new Set();
	if (seen.has(value) || depth > DEPTH) return 2;
	seen.add(value);
	if (ArrayBuffer.isView(value)) {
		if (!parts || value.byteLength <= 256) return value.byteLength + 8;
		const view = new Uint8Array(
			value.buffer as ArrayBuffer,
			value.byteOffset,
			value.byteLength,
		);
		parts.push(view);
		return view.length + 8;
	}
	const tag = Reflect.apply(tagOf, value, EMPTY) as string;
	if (tag === '[object ArrayBuffer]') {
		const length = (value as ArrayBuffer).byteLength;
		if (!parts || length <= 256) return length + 4;
		const view = new Uint8Array(value as ArrayBuffer);
		parts.push(view);
		return view.length + 4;
	}
	if (tag === '[object Blob]' || tag === '[object File]')
		return (value as Blob).size + 32;
	let size = 3;
	if (tag === '[object Map]')
		for (const [key, entry] of value as Map<unknown, unknown>)
			size +=
				measure(key, parts, seen, depth + 1, tagOf) +
				measure(entry, parts, seen, depth + 1, tagOf);
	else if (tag === '[object Set]')
		for (const entry of value as Set<unknown>)
			size += measure(entry, parts, seen, depth + 1, tagOf);
	else {
		const hasOwn = Object.prototype.hasOwnProperty;
		for (const key in value)
			if (hasOwn.call(value, key))
				size +=
					measure(key, parts, seen, depth + 1, tagOf) +
					measure(
						(value as Record<string, unknown>)[key],
						parts,
						seen,
						depth + 1,
						tagOf,
					);
	}
	return size;
}

/**
 * What one record takes: its overhead, its key, and its value, compressed
 * when large. `tagOf` is Object.prototype.toString as taken before the page
 * ran.
 */
export function recordSize(
	key: unknown,
	value: unknown,
	tagOf: typeof Object.prototype.toString,
): number {
	const parts: Part[] | null =
		typeof value === 'string' || (typeof value === 'object' && value !== null)
			? []
			: null;
	const serialized = measure(value, parts, null, 0, tagOf);
	let size = serialized;
	if (parts && serialized > COMPRESS_OVER) {
		let raw = 0;
		let packed = 0;
		for (const part of parts) {
			raw += part.length;
			packed += compressed(part);
		}
		size = serialized - raw + packed;
	}
	return RECORD_BYTES + measure(key, null, null, 0, tagOf) + size;
}
