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

function head(major: number, value: number): number[] {
	const type = major << 5;
	if (value < 24) return [type | value];
	if (value < 0x100) return [type | 24, value];
	if (value < 0x10000) return [type | 25, value >> 8, value & 0xff];
	if (value < 0x100000000) {
		return [
			type | 26,
			(value >>> 24) & 0xff,
			(value >>> 16) & 0xff,
			(value >>> 8) & 0xff,
			value & 0xff,
		];
	}
	const hi = Math.floor(value / 0x100000000);
	const lo = value >>> 0;
	return [
		type | 27,
		(hi >>> 24) & 0xff,
		(hi >>> 16) & 0xff,
		(hi >>> 8) & 0xff,
		hi & 0xff,
		(lo >>> 24) & 0xff,
		(lo >>> 16) & 0xff,
		(lo >>> 8) & 0xff,
		lo & 0xff,
	];
}

function withHead(major: number, bytes: Uint8Array): Uint8Array {
	const prefix = head(major, bytes.length);
	const out = new Uint8Array(prefix.length + bytes.length);
	out.set(prefix, 0);
	out.set(bytes, prefix.length);
	return out;
}

function compare(a: Uint8Array, b: Uint8Array): number {
	if (a.length !== b.length) return a.length - b.length;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
	return 0;
}

function compareEntry(
	a: [Uint8Array, Uint8Array],
	b: [Uint8Array, Uint8Array],
): number {
	return compare(a[0], b[0]);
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

export function encodeCBOR(value: CBORValue): Uint8Array {
	// the simple values true and false (major type 7)
	if (typeof value === 'boolean') return new Uint8Array([value ? 0xf5 : 0xf4]);
	if (typeof value === 'number') {
		if (!Number.isSafeInteger(value))
			throw new RangeError('CBOR integer must be a safe integer');
		return new Uint8Array(value < 0 ? head(1, -1 - value) : head(0, value));
	}
	if (typeof value === 'string') return withHead(3, UTF8_ENCODER.encode(value));
	if (value instanceof Uint8Array) return withHead(2, value);
	if (value instanceof Map) {
		const entries: [Uint8Array, Uint8Array][] = new Array(value.size);
		let idx = 0;
		for (const [key, item] of value) {
			entries[idx++] = [encodeCBOR(key), encodeCBOR(item)];
		}
		entries.sort(compareEntry);
		const parts: ArrayLike<number>[] = new Array(1 + entries.length * 2);
		parts[0] = head(5, entries.length);
		for (let i = 0; i < entries.length; i++) {
			parts[1 + i * 2] = entries[i][0];
			parts[2 + i * 2] = entries[i][1];
		}
		return concat(parts);
	}
	const parts: ArrayLike<number>[] = new Array(1 + value.length);
	parts[0] = head(4, value.length);
	for (let i = 0; i < value.length; i++) parts[1 + i] = encodeCBOR(value[i]);
	return concat(parts);
}
