// Reading a .crx (versions 2 and 3) down to its zip, and Chrome's extension
// id: the first 16 bytes of the SHA-256 of the public key, as hex mapped
// 0-f to a-p. Ported from STicks (src/crx.ts).
const encoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);
function encodeAsciiOrUtf8(text: string): Uint8Array<ArrayBuffer> {
	const len = text.length;
	if (len === 0) return EMPTY_BYTES;
	if (len <= 128) {
		const out = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			const c = text.charCodeAt(i);
			if (c >= 0x80) return encoder.encode(text);
			out[i] = c;
		}
		return out;
	}
	return encoder.encode(text);
}

export interface CrxParts {
	zip: Uint8Array;
	/** the id the CRX3 header declares (32 letters a-p) */
	crxId: string | null;
	/** the CRX2 public key */
	publicKey: Uint8Array | null;
}

/** an extension id: 32 letters a-p */
export const EXTENSION_ID = /^[a-p]{32}$/;

const ID_LUT: string[] = Array.from({ length: 256 }, (_, b) =>
	String.fromCharCode(97 + (b >> 4), 97 + (b & 15)),
);

/** Chrome's id alphabet over the first 16 bytes of a hash */
export function idFromBytes(bytes: Uint8Array): string {
	let id = '';
	const end = Math.min(16, bytes.length);
	for (let i = 0; i < end; i++) id += ID_LUT[bytes[i]];
	return id;
}

/** the id of a public key (manifest `key`, a CRX2 key) */
export async function idFromKey(key: Uint8Array): Promise<string> {
	return idFromBytes(
		new Uint8Array(
			await crypto.subtle.digest('SHA-256', key as Uint8Array<ArrayBuffer>),
		),
	);
}

/**
 * The id of an extension that carries no key, from a text of its own (its
 * name and file name): stable across reinstalls of the same package, as
 * Chrome's unpacked ids are stable for one path
 */
export async function idFromText(text: string): Promise<string> {
	return idFromKey(encodeAsciiOrUtf8(text));
}

function readVarint(bytes: Uint8Array, at: number): [number, number] {
	let value = 0;
	let shift = 0;
	for (;;) {
		if (at >= bytes.length) throw new Error('truncated crx header');
		const byte = bytes[at++];
		value += (byte & 0x7f) * 2 ** shift;
		if (!(byte & 0x80)) return [value, at];
		shift += 7;
		if (shift > 49) throw new Error('corrupt crx header');
	}
}

/** the first length-delimited field `field` of a protobuf message */
function protobufField(bytes: Uint8Array, field: number): Uint8Array | null {
	let at = 0;
	while (at < bytes.length) {
		const [key, next] = readVarint(bytes, at);
		at = next;
		const type = key & 7;
		const number = Math.floor(key / 8);
		if (type === 2) {
			const [length, start] = readVarint(bytes, at);
			if (start + length > bytes.length)
				throw new Error('truncated crx header');
			if (number === field) return bytes.subarray(start, start + length);
			at = start + length;
		} else if (type === 0) at = readVarint(bytes, at)[1];
		else if (type === 5) {
			if (at + 4 > bytes.length) throw new Error('truncated crx header');
			at += 4;
		} else if (type === 1) {
			if (at + 8 > bytes.length) throw new Error('truncated crx header');
			at += 8;
		} else return null;
	}
	return null;
}

/** whether the bytes start as a .crx does */
export function isCrx(bytes: Uint8Array): boolean {
	return (
		bytes.length >= 16 &&
		bytes[0] === 0x43 &&
		bytes[1] === 0x72 &&
		bytes[2] === 0x32 &&
		bytes[3] === 0x34
	);
}

/** split a .crx into its zip and what its header says of the id; a plain .zip passes through */
export function parseCrx(bytes: Uint8Array): CrxParts {
	if (!isCrx(bytes)) return { zip: bytes, crxId: null, publicKey: null };
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = view.getUint32(4, true);
	if (version === 2) {
		const keyLength = view.getUint32(8, true);
		const signatureLength = view.getUint32(12, true);
		if (16 + keyLength + signatureLength > bytes.length)
			throw new Error('truncated crx2 header');
		return {
			zip: bytes.subarray(16 + keyLength + signatureLength),
			crxId: null,
			publicKey: bytes.subarray(16, 16 + keyLength),
		};
	}
	if (version === 3) {
		const headerLength = view.getUint32(8, true);
		if (12 + headerLength > bytes.length)
			throw new Error('truncated crx3 header');
		const header = bytes.subarray(12, 12 + headerLength);
		let crxId: string | null = null;
		try {
			// CrxFileHeader.signed_header_data (10000) is a SignedData whose
			// crx_id (1) is the id's 16 bytes
			const signed = protobufField(header, 10000);
			const id = signed && protobufField(signed, 1);
			if (id && id.length === 16) crxId = idFromBytes(id);
		} catch (error) {
			crxId = null;
		}
		return { zip: bytes.subarray(12 + headerLength), crxId, publicKey: null };
	}
	throw new Error(
		`this .crx is version ${version}; STomp reads versions 2 and 3`,
	);
}
