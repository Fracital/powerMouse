// A ZIP reader for extension packages, with the browser's
// DecompressionStream for deflate: no ZIP64, no encryption, which is what
// extensions use. Ported from STicks (src/zip.ts).
const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const decoder = new TextDecoder();

export interface ZipEntry {
	name: string;
	/** 0 stored, 8 deflate */
	method: number;
	/** the stored bytes' size, and the file's own */
	compressedSize: number;
	size: number;
	/** where the stored bytes start in the archive */
	dataOffset(): number;
	read(): Promise<Uint8Array>;
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([data as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream('deflate-raw'));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** the files of a ZIP archive (directories left out) */
export function readZip(bytes: Uint8Array): ZipEntry[] {
	if (bytes.length < 22) throw new Error('it is not a zip archive');
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = -1;
	const floor = Math.max(0, bytes.length - 22 - 0xffff);
	for (let at = bytes.length - 22; at >= floor; at--)
		if (
			view.getUint32(at, true) === EOCD &&
			at + 22 + view.getUint16(at + 20, true) === bytes.length
		) {
			end = at;
			break;
		}
	if (end < 0) throw new Error('it is not a zip archive');
	const count = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	if (count === 0xffff || at === 0xffffffff)
		throw new Error('ZIP64 archives are not supported');
	const entries: ZipEntry[] = [];
	for (let index = 0; index < count; index++) {
		if (at + 46 > bytes.length || view.getUint32(at, true) !== CENTRAL)
			throw new Error('its zip central directory is corrupt');
		const flags = view.getUint16(at + 8, true);
		const method = view.getUint16(at + 10, true);
		const compressedSize = view.getUint32(at + 20, true);
		const size = view.getUint32(at + 24, true);
		const nameLength = view.getUint16(at + 28, true);
		const extraLength = view.getUint16(at + 30, true);
		const commentLength = view.getUint16(at + 32, true);
		const local = view.getUint32(at + 42, true);
		const next = at + 46 + nameLength + extraLength + commentLength;
		if (next > bytes.length)
			throw new Error('its zip central directory is corrupt');
		const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
		at = next;
		if (name.endsWith('/')) continue;
		if (flags & 1) throw new Error(`${name} is encrypted`);
		if (
			compressedSize === 0xffffffff ||
			size === 0xffffffff ||
			local === 0xffffffff
		)
			throw new Error('ZIP64 archives are not supported');
		if (method !== 0 && method !== 8)
			throw new Error(`${name} uses unsupported compression ${method}`);
		const dataOffset = () => {
			if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL)
				throw new Error(`its zip entry ${name} is corrupt`);
			const start =
				local +
				30 +
				view.getUint16(local + 26, true) +
				view.getUint16(local + 28, true);
			if (start > bytes.length)
				throw new Error(`its zip entry ${name} is corrupt`);
			return start;
		};
		entries.push({
			name,
			method,
			compressedSize,
			size,
			dataOffset,
			read: async () => {
				const start = dataOffset();
				if (start + compressedSize > bytes.length)
					throw new Error(`its zip entry ${name} is truncated`);
				const data = bytes.subarray(start, start + compressedSize);
				return method === 0 ? data.slice() : inflate(data);
			},
		});
	}
	return entries;
}
