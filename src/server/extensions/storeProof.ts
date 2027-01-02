// Chromium's CRX3_WITH_PUBLISHER_PROOF (components/crx_file/crx_verifier.cc).
// The signature covers the signed header and the ZIP, not just the manifest.
import { idFromBytes } from '../../extensions/crx';

const PUBLISHER =
	'61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf';
const hexNib = (c: number): number => (c <= 57 ? c - 48 : (c | 32) - 87);
const PUBLISHER_BYTES = new Uint8Array(32);
for (let i = 0; i < 32; i++)
	PUBLISHER_BYTES[i] =
		(hexNib(PUBLISHER.charCodeAt(i * 2)) << 4) |
		hexNib(PUBLISHER.charCodeAt(i * 2 + 1));
const SIGNED_DATA_PREFIX = new TextEncoder().encode('CRX3 SignedData\0');
const RSA_ALGO = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
const ECDSA_IMPORT = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_VERIFY = { name: 'ECDSA', hash: 'SHA-256' } as const;
const KEY_USAGES: KeyUsage[] = ['verify'];

const invalid = (): never => {
	throw new Error('Invalid Chrome Web Store package signature');
};

function matchesPublisher(hash: Uint8Array) {
	if (hash.length !== 32) return false;
	for (let i = 0; i < 32; i++) {
		if (hash[i] !== PUBLISHER_BYTES[i]) return false;
	}
	return true;
}

/** CRX3's protobuf messages use length-delimited fields. Reject truncated or unsupported encodings. */
function fields(bytes: Uint8Array) {
	let at = 0;
	const uint = () => {
		let n = 0;
		for (let shift = 0; at < bytes.length && shift < 35; shift += 7) {
			const byte = bytes[at++];
			n += (byte & 127) * 2 ** shift;
			if (byte < 128) return n;
		}
		return invalid();
	};
	const out = new Map<number, Uint8Array[]>();
	while (at < bytes.length) {
		const tag = uint();
		if (tag % 8 !== 2 || tag < 8) invalid();
		const size = uint();
		if (size > bytes.length - at) invalid();
		const id = Math.floor(tag / 8);
		let list = out.get(id);
		if (!list) {
			list = [];
			out.set(id, list);
		}
		list.push(bytes.subarray(at, at + size));
		at += size;
	}
	return out;
}

/** Exactly one value: no ambiguity between the verifier and the ZIP reader. */
function one(fields: Map<number, Uint8Array[]>, tag: number) {
	const list = fields.get(tag);
	return list?.length === 1 ? list[0] : invalid();
}

/** A DER ECDSA P-256 signature to WebCrypto's two fixed-width integers. */
function ecdsaSignature(der: Uint8Array) {
	if (der.length < 2 || der[0] !== 48 || der[1] !== der.length - 2) invalid();
	const raw = new Uint8Array(64);
	let at = 2;
	for (let end = 32; end <= 64; end += 32) {
		if (at + 2 > der.length || der[at++] !== 2) invalid();
		const size = der[at++];
		if (!size || size > 33 || at + size > der.length || der[at] >= 128)
			invalid();
		let n = der.subarray(at, at + size);
		at += size;
		if (n.length > 1 && n[0] === 0) {
			if (n[1] < 128) invalid();
			n = n.subarray(1);
		}
		if (n.length > 32) invalid();
		raw.set(n, end - n.length);
	}
	if (at !== der.length) invalid();
	return raw;
}

const readU32LE = (bytes: Uint8Array, off: number): number =>
	(bytes[off] |
		(bytes[off + 1] << 8) |
		(bytes[off + 2] << 16) |
		(bytes[off + 3] << 24)) >>>
	0;

const writeU32LE = (bytes: Uint8Array, off: number, value: number): void => {
	bytes[off] = value & 0xff;
	bytes[off + 1] = (value >>> 8) & 0xff;
	bytes[off + 2] = (value >>> 16) & 0xff;
	bytes[off + 3] = (value >>> 24) & 0xff;
};

export async function verifyStorePackage(bytes: Uint8Array, expected: string) {
	if (bytes.length < 12) invalid();
	const end = 12 + readU32LE(bytes, 8);
	if (
		readU32LE(bytes, 0) !== 0x34327243 ||
		readU32LE(bytes, 4) !== 3 ||
		end >= bytes.length
	)
		invalid();
	const encoded = bytes.subarray(12, end);
	for (
		let at = encoded.indexOf(0x50);
		at !== -1 && at + 3 < encoded.length;
		at = encoded.indexOf(0x50, at + 1)
	) {
		if (encoded[at + 1] === 0x4b) {
			const sig = (encoded[at + 2] << 8) | encoded[at + 3];
			if (sig === 0x506 || sig === 0x607 || sig === 0x606) invalid();
		}
	}
	const proofs = fields(encoded);
	const signed = one(proofs, 10000);
	const id = one(fields(signed), 1);
	if (id.length !== 16 || idFromBytes(id) !== expected) invalid();
	const data = new Uint8Array(
		SIGNED_DATA_PREFIX.length + 4 + signed.length + bytes.length - end,
	);
	data.set(SIGNED_DATA_PREFIX);
	writeU32LE(data, SIGNED_DATA_PREFIX.length, signed.length);
	data.set(signed, SIGNED_DATA_PREFIX.length + 4);
	data.set(bytes.subarray(end), SIGNED_DATA_PREFIX.length + 4 + signed.length);
	let developer = false;
	let publisher = false;
	for (let type = 2; type <= 3; type++) {
		const list = proofs.get(type);
		if (!list) continue;
		for (const proof of list) {
			const values = fields(proof);
			const spki = one(values, 1) as Uint8Array<ArrayBuffer>;
			const signature = one(values, 2) as Uint8Array<ArrayBuffer>;
			const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', spki));
			const rsa = type === 2;
			let valid = false;
			try {
				const key = await crypto.subtle.importKey(
					'spki',
					spki,
					rsa ? RSA_ALGO : ECDSA_IMPORT,
					false,
					KEY_USAGES,
				);
				valid = await crypto.subtle.verify(
					rsa ? RSA_ALGO : ECDSA_VERIFY,
					key,
					rsa ? signature : ecdsaSignature(signature),
					data,
				);
			} catch {
				invalid();
			}
			if (!valid) invalid();
			developer ||= idFromBytes(hash) === expected;
			publisher ||= matchesPublisher(hash);
		}
	}
	if (!developer || !publisher) invalid();
}
