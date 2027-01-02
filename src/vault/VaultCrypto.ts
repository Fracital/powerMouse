import { decodeBase64, encodeBase64 } from '../base64';
import {
	DEFAULT_KDF_ITERATIONS,
	type EncryptedCipherPayload,
	type EncryptedFolderPayload,
	type PassphraseGeneratorOptions,
	type PasswordGeneratorOptions,
	type SymmetricKey,
	type TotpOptions,
	type TotpResult,
	type VaultCard,
	type VaultCipher,
	type VaultCipherInput,
	type VaultField,
	type VaultFolder,
	type VaultIdentity,
	type VaultLogin,
	type VaultLoginUri,
	type VaultPasskey,
} from './types';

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
const decoder = new TextDecoder();

function getSubtle(): SubtleCrypto {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) {
		throw new Error('WebCrypto SubtleCrypto is not available in this context');
	}
	return subtle;
}

function getRandomBytes(length: number): Uint8Array {
	const out = new Uint8Array(length);
	globalThis.crypto.getRandomValues(out);
	return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
	return encodeBase64(bytes);
}

export function base64ToBytes(b64: string): Uint8Array {
	return decodeBase64(b64.trim());
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) {
		diff |= a[i] ^ b[i];
	}
	return diff === 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
	let total = 0;
	for (const p of parts) total += p.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

/**
 * Derive the 32-byte Bitwarden Master Key via PBKDF2-SHA256.
 * Salt is the lowercased, trimmed email address in UTF-8.
 */
export async function deriveMasterKey(
	password: string,
	email: string,
	iterations: number = DEFAULT_KDF_ITERATIONS,
): Promise<Uint8Array> {
	if (!Number.isInteger(iterations) || iterations < 1) {
		throw new RangeError('PBKDF2 iterations must be a positive integer');
	}
	const subtle = getSubtle();
	const pwBytes = encodeAsciiOrUtf8(password);
	const saltBytes = encodeAsciiOrUtf8(email.trim().toLowerCase());
	const baseKey = await subtle.importKey(
		'raw',
		toArrayBuffer(pwBytes),
		'PBKDF2',
		false,
		['deriveBits'],
	);
	const bits = await subtle.deriveBits(
		{
			name: 'PBKDF2',
			hash: 'SHA-256',
			salt: toArrayBuffer(saltBytes),
			iterations,
		},
		baseKey,
		256,
	);
	return new Uint8Array(bits);
}

/**
 * Derive the Bitwarden Master Password Hash (sent to the server for auth).
 * PBKDF2-SHA256(password = masterKey, salt = UTF8(masterPassword), iterations = 1) -> base64.
 */
export async function deriveMasterPasswordHash(
	masterKey: Uint8Array,
	password: string,
	iterations = 1,
): Promise<string> {
	if (!Number.isInteger(iterations) || iterations < 1) {
		throw new RangeError('PBKDF2 iterations must be a positive integer');
	}
	const subtle = getSubtle();
	const saltBytes = encodeAsciiOrUtf8(password);
	const baseKey = await subtle.importKey(
		'raw',
		toArrayBuffer(masterKey),
		'PBKDF2',
		false,
		['deriveBits'],
	);
	const bits = await subtle.deriveBits(
		{
			name: 'PBKDF2',
			hash: 'SHA-256',
			salt: toArrayBuffer(saltBytes),
			iterations,
		},
		baseKey,
		256,
	);
	return bytesToBase64(new Uint8Array(bits));
}

/**
 * RFC 5869 HKDF-Expand (SHA-256) with PRK = masterKey directly, matching
 * Bitwarden's Master Key stretching ("enc" -> 32B encKey, "mac" -> 32B macKey).
 */
async function hkdfExpandSha256(
	prk: Uint8Array,
	info: string,
	length = 32,
): Promise<Uint8Array> {
	const subtle = getSubtle();
	const hmacKey = await subtle.importKey(
		'raw',
		toArrayBuffer(prk),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const infoBytes = encodeAsciiOrUtf8(info);
	const blocks: Uint8Array[] = [];
	let prev = new Uint8Array(0);
	let collected = 0;
	let counter = 1;
	while (collected < length) {
		const prevLen = prev.length;
		const input = new Uint8Array(prevLen + infoBytes.length + 1);
		if (prevLen) input.set(prev, 0);
		if (infoBytes.length) input.set(infoBytes, prevLen);
		input[prevLen + infoBytes.length] = counter;
		const sig = new Uint8Array(
			await subtle.sign('HMAC', hmacKey, toArrayBuffer(input)),
		);
		blocks.push(sig);
		prev = sig;
		collected += sig.length;
		counter++;
	}
	return concatBytes(...blocks).subarray(0, length);
}

/**
 * Stretch the 32-byte Master Key into a 64-byte SymmetricKey (32B enc + 32B mac).
 */
export async function stretchMasterKey(
	masterKey: Uint8Array,
): Promise<SymmetricKey> {
	const encKey = await hkdfExpandSha256(masterKey, 'enc', 32);
	const macKey = await hkdfExpandSha256(masterKey, 'mac', 32);
	const raw = concatBytes(encKey, macKey);
	return {
		encKey: raw.subarray(0, 32),
		macKey: raw.subarray(32, 64),
		raw,
	};
}

/**
 * Generate a fresh random 64-byte SymmetricKey (32B AES-256 key + 32B HMAC-SHA256 key).
 */
export function generateSymmetricKey(): SymmetricKey {
	const raw = getRandomBytes(64);
	return {
		encKey: raw.subarray(0, 32),
		macKey: raw.subarray(32, 64),
		raw,
	};
}

/**
 * Create a SymmetricKey view from a 64-byte buffer.
 */
export function symmetricKeyFromBytes(bytes: Uint8Array): SymmetricKey {
	if (bytes.length !== 64) {
		throw new RangeError(`Symmetric key must be 64 bytes, got ${bytes.length}`);
	}
	const raw = new Uint8Array(64);
	raw.set(bytes);
	return {
		encKey: raw.subarray(0, 32),
		macKey: raw.subarray(32, 64),
		raw,
	};
}

/**
 * Overwrite key bytes in memory with zeros.
 */
export function zeroKey(
	key: SymmetricKey | Uint8Array | null | undefined,
): void {
	if (!key) return;
	if (key instanceof Uint8Array) {
		key.fill(0);
		return;
	}
	key.encKey.fill(0);
	key.macKey.fill(0);
	key.raw.fill(0);
}

/**
 * Encrypt raw bytes into a Bitwarden EncString type 2:
 * `2.<base64(iv)>|<base64(ciphertext)>|<base64(hmac)>`
 * using AES-256-CBC + HMAC-SHA256 over (iv || ciphertext).
 */
export async function encryptBytes(
	plain: Uint8Array,
	key: SymmetricKey,
): Promise<string> {
	const subtle = getSubtle();
	const iv = getRandomBytes(16);
	const aesKey = await subtle.importKey(
		'raw',
		toArrayBuffer(key.encKey),
		{ name: 'AES-CBC' },
		false,
		['encrypt'],
	);
	const ctBuf = await subtle.encrypt(
		{ name: 'AES-CBC', iv: toArrayBuffer(iv) },
		aesKey,
		toArrayBuffer(plain),
	);
	const ct = new Uint8Array(ctBuf);
	const macKey = await subtle.importKey(
		'raw',
		toArrayBuffer(key.macKey),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const macBuf = await subtle.sign(
		'HMAC',
		macKey,
		toArrayBuffer(concatBytes(iv, ct)),
	);
	const mac = new Uint8Array(macBuf);
	return `2.${bytesToBase64(iv)}|${bytesToBase64(ct)}|${bytesToBase64(mac)}`;
}

/**
 * Decrypt a Bitwarden EncString type 2 (`2.<iv>|<ct>|<mac>`) back to raw bytes.
 * Verifies HMAC-SHA256 in constant time before decrypting.
 */
export async function decryptBytes(
	encString: string,
	key: SymmetricKey,
): Promise<Uint8Array> {
	if (typeof encString !== 'string' || !encString.startsWith('2.')) {
		throw new Error('Unsupported or malformed EncString (expected type 2)');
	}
	const p1 = encString.indexOf('|', 2);
	const p2 = p1 === -1 ? -1 : encString.indexOf('|', p1 + 1);
	if (p1 === -1 || p2 === -1 || encString.indexOf('|', p2 + 1) !== -1) {
		throw new Error('Malformed type-2 EncString: expected iv|ct|mac');
	}
	const iv = base64ToBytes(encString.slice(2, p1));
	const ct = base64ToBytes(encString.slice(p1 + 1, p2));
	const mac = base64ToBytes(encString.slice(p2 + 1));
	if (iv.length !== 16 || mac.length !== 32 || ct.length === 0) {
		throw new Error('Invalid EncString component lengths');
	}

	const subtle = getSubtle();
	const macKey = await subtle.importKey(
		'raw',
		toArrayBuffer(key.macKey),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign'],
	);
	const expectedMac = new Uint8Array(
		await subtle.sign('HMAC', macKey, toArrayBuffer(concatBytes(iv, ct))),
	);
	if (!constantTimeEqual(mac, expectedMac)) {
		throw new Error('EncString MAC verification failed');
	}

	const aesKey = await subtle.importKey(
		'raw',
		toArrayBuffer(key.encKey),
		{ name: 'AES-CBC' },
		false,
		['decrypt'],
	);
	const plainBuf = await subtle.decrypt(
		{ name: 'AES-CBC', iv: toArrayBuffer(iv) },
		aesKey,
		toArrayBuffer(ct),
	);
	return new Uint8Array(plainBuf);
}

export async function encryptString(
	plain: string,
	key: SymmetricKey,
): Promise<string> {
	return encryptBytes(encodeAsciiOrUtf8(plain), key);
}

export async function decryptString(
	encString: string,
	key: SymmetricKey,
): Promise<string> {
	const bytes = await decryptBytes(encString, key);
	return decoder.decode(bytes);
}

export async function wrapSymmetricKey(
	symKey: SymmetricKey,
	stretchedMasterKey: SymmetricKey,
): Promise<string> {
	return encryptBytes(symKey.raw, stretchedMasterKey);
}

export async function unwrapSymmetricKey(
	protectedKey: string,
	stretchedMasterKey: SymmetricKey,
): Promise<SymmetricKey> {
	const raw = await decryptBytes(protectedKey, stretchedMasterKey);
	return symmetricKeyFromBytes(raw);
}

async function encOpt(
	value: string | null | undefined,
	key: SymmetricKey,
): Promise<string | null | undefined> {
	if (value === null || value === undefined || value === '') return value;
	return encryptString(value, key);
}

async function decOpt(
	value: string | null | undefined,
	key: SymmetricKey,
): Promise<string | null | undefined> {
	if (value === null || value === undefined || value === '') return value;
	if (!value.startsWith('2.')) return value;
	return decryptString(value, key);
}

async function encryptPasskey(
	pk: VaultPasskey,
	key: SymmetricKey,
): Promise<VaultPasskey> {
	return {
		credentialId: (await encOpt(pk.credentialId, key)) ?? '',
		keyType: (await encOpt(pk.keyType, key)) ?? '',
		keyAlgorithm: (await encOpt(pk.keyAlgorithm, key)) ?? '',
		keyCurve: (await encOpt(pk.keyCurve, key)) ?? '',
		keyValue: (await encOpt(pk.keyValue, key)) ?? '',
		rpId: (await encOpt(pk.rpId, key)) ?? '',
		userHandle: (await encOpt(pk.userHandle, key)) ?? '',
		userName: await encOpt(pk.userName, key),
		counter: (await encOpt(pk.counter, key)) ?? '',
		rpName: await encOpt(pk.rpName, key),
		userDisplayName: await encOpt(pk.userDisplayName, key),
		discoverable: (await encOpt(pk.discoverable, key)) ?? '',
		creationDate: pk.creationDate,
	};
}

async function decryptPasskey(
	pk: VaultPasskey,
	key: SymmetricKey,
): Promise<VaultPasskey> {
	return {
		credentialId: (await decOpt(pk.credentialId, key)) ?? '',
		keyType: (await decOpt(pk.keyType, key)) ?? '',
		keyAlgorithm: (await decOpt(pk.keyAlgorithm, key)) ?? '',
		keyCurve: (await decOpt(pk.keyCurve, key)) ?? '',
		keyValue: (await decOpt(pk.keyValue, key)) ?? '',
		rpId: (await decOpt(pk.rpId, key)) ?? '',
		userHandle: (await decOpt(pk.userHandle, key)) ?? '',
		userName: await decOpt(pk.userName, key),
		counter: (await decOpt(pk.counter, key)) ?? '',
		rpName: await decOpt(pk.rpName, key),
		userDisplayName: await decOpt(pk.userDisplayName, key),
		discoverable: (await decOpt(pk.discoverable, key)) ?? '',
		creationDate: pk.creationDate,
	};
}

async function encryptLogin(
	login: VaultLogin,
	key: SymmetricKey,
): Promise<VaultLogin> {
	const uris: VaultLoginUri[] | undefined = login.uris
		? await Promise.all(
				login.uris.map(async (u) => ({
					uri: (await encOpt(u.uri, key)) ?? '',
					match: u.match ?? null,
				})),
			)
		: undefined;
	const fido2Credentials: VaultPasskey[] | undefined = login.fido2Credentials
		? await Promise.all(
				login.fido2Credentials.map((pk) => encryptPasskey(pk, key)),
			)
		: undefined;
	return {
		username: await encOpt(login.username, key),
		password: await encOpt(login.password, key),
		totp: await encOpt(login.totp, key),
		uris,
		fido2Credentials,
		passwordRevisionDate: login.passwordRevisionDate ?? null,
	};
}

async function decryptLogin(
	login: VaultLogin,
	key: SymmetricKey,
): Promise<VaultLogin> {
	const uris: VaultLoginUri[] | undefined = login.uris
		? await Promise.all(
				login.uris.map(async (u) => ({
					uri: (await decOpt(u.uri, key)) ?? '',
					match: u.match ?? null,
				})),
			)
		: undefined;
	const fido2Credentials: VaultPasskey[] | undefined = login.fido2Credentials
		? await Promise.all(
				login.fido2Credentials.map((pk) => decryptPasskey(pk, key)),
			)
		: undefined;
	return {
		username: await decOpt(login.username, key),
		password: await decOpt(login.password, key),
		totp: await decOpt(login.totp, key),
		uris,
		fido2Credentials,
		passwordRevisionDate: login.passwordRevisionDate ?? null,
	};
}

async function encryptCard(
	card: VaultCard,
	key: SymmetricKey,
): Promise<VaultCard> {
	return {
		cardholderName: await encOpt(card.cardholderName, key),
		brand: await encOpt(card.brand, key),
		number: await encOpt(card.number, key),
		expMonth: await encOpt(card.expMonth, key),
		expYear: await encOpt(card.expYear, key),
		code: await encOpt(card.code, key),
	};
}

async function decryptCard(
	card: VaultCard,
	key: SymmetricKey,
): Promise<VaultCard> {
	return {
		cardholderName: await decOpt(card.cardholderName, key),
		brand: await decOpt(card.brand, key),
		number: await decOpt(card.number, key),
		expMonth: await decOpt(card.expMonth, key),
		expYear: await decOpt(card.expYear, key),
		code: await decOpt(card.code, key),
	};
}

async function encryptIdentity(
	id: VaultIdentity,
	key: SymmetricKey,
): Promise<VaultIdentity> {
	return {
		title: await encOpt(id.title, key),
		firstName: await encOpt(id.firstName, key),
		middleName: await encOpt(id.middleName, key),
		lastName: await encOpt(id.lastName, key),
		address1: await encOpt(id.address1, key),
		address2: await encOpt(id.address2, key),
		address3: await encOpt(id.address3, key),
		city: await encOpt(id.city, key),
		state: await encOpt(id.state, key),
		postalCode: await encOpt(id.postalCode, key),
		country: await encOpt(id.country, key),
		company: await encOpt(id.company, key),
		email: await encOpt(id.email, key),
		phone: await encOpt(id.phone, key),
		ssn: await encOpt(id.ssn, key),
		username: await encOpt(id.username, key),
		passportNumber: await encOpt(id.passportNumber, key),
		licenseNumber: await encOpt(id.licenseNumber, key),
	};
}

async function decryptIdentity(
	id: VaultIdentity,
	key: SymmetricKey,
): Promise<VaultIdentity> {
	return {
		title: await decOpt(id.title, key),
		firstName: await decOpt(id.firstName, key),
		middleName: await decOpt(id.middleName, key),
		lastName: await decOpt(id.lastName, key),
		address1: await decOpt(id.address1, key),
		address2: await decOpt(id.address2, key),
		address3: await decOpt(id.address3, key),
		city: await decOpt(id.city, key),
		state: await decOpt(id.state, key),
		postalCode: await decOpt(id.postalCode, key),
		country: await decOpt(id.country, key),
		company: await decOpt(id.company, key),
		email: await decOpt(id.email, key),
		phone: await decOpt(id.phone, key),
		ssn: await decOpt(id.ssn, key),
		username: await decOpt(id.username, key),
		passportNumber: await decOpt(id.passportNumber, key),
		licenseNumber: await decOpt(id.licenseNumber, key),
	};
}

async function encryptFields(
	fields: VaultField[] | null | undefined,
	key: SymmetricKey,
): Promise<VaultField[] | null | undefined> {
	if (!fields) return fields;
	return Promise.all(
		fields.map(async (f) => ({
			name: (await encOpt(f.name, key)) ?? '',
			value: (await encOpt(f.value, key)) ?? '',
			type: f.type,
		})),
	);
}

async function decryptFields(
	fields: VaultField[] | null | undefined,
	key: SymmetricKey,
): Promise<VaultField[] | null | undefined> {
	if (!fields) return fields;
	return Promise.all(
		fields.map(async (f) => ({
			name: (await decOpt(f.name, key)) ?? '',
			value: (await decOpt(f.value, key)) ?? '',
			type: f.type,
		})),
	);
}

export async function encryptCipher(
	cipher: VaultCipherInput,
	key: SymmetricKey,
): Promise<EncryptedCipherPayload> {
	const payload: EncryptedCipherPayload = {
		type: cipher.type,
		name: await encryptString(cipher.name, key),
		notes: await encOpt(cipher.notes, key),
		folderId: cipher.folderId ?? null,
		favorite: Boolean(cipher.favorite),
		reprompt: cipher.reprompt ?? 0,
		login: cipher.login ? await encryptLogin(cipher.login, key) : null,
		secureNote: cipher.secureNote ? { type: cipher.secureNote.type } : null,
		card: cipher.card ? await encryptCard(cipher.card, key) : null,
		identity: cipher.identity
			? await encryptIdentity(cipher.identity, key)
			: null,
		fields: await encryptFields(cipher.fields, key),
	};
	if (cipher.id) payload.id = cipher.id;
	if (cipher.creationDate) payload.creationDate = cipher.creationDate;
	if (cipher.revisionDate) payload.revisionDate = cipher.revisionDate;
	if (cipher.deletedDate !== undefined)
		payload.deletedDate = cipher.deletedDate;
	return payload;
}

export async function decryptCipher(
	encrypted: EncryptedCipherPayload,
	key: SymmetricKey,
): Promise<VaultCipher> {
	return {
		id: encrypted.id ?? '',
		type: encrypted.type,
		name: (await decOpt(encrypted.name, key)) ?? '',
		notes: await decOpt(encrypted.notes, key),
		folderId: encrypted.folderId ?? null,
		favorite: Boolean(encrypted.favorite),
		reprompt: encrypted.reprompt ?? 0,
		login: encrypted.login ? await decryptLogin(encrypted.login, key) : null,
		secureNote: encrypted.secureNote
			? { type: encrypted.secureNote.type }
			: null,
		card: encrypted.card ? await decryptCard(encrypted.card, key) : null,
		identity: encrypted.identity
			? await decryptIdentity(encrypted.identity, key)
			: null,
		fields: await decryptFields(encrypted.fields, key),
		creationDate: encrypted.creationDate,
		revisionDate: encrypted.revisionDate,
		deletedDate: encrypted.deletedDate ?? null,
	};
}

export async function encryptFolder(
	name: string,
	key: SymmetricKey,
): Promise<EncryptedFolderPayload> {
	return { name: await encryptString(name, key) };
}

export async function decryptFolder(
	encrypted: EncryptedFolderPayload & { id: string },
	key: SymmetricKey,
): Promise<VaultFolder> {
	return {
		id: encrypted.id,
		name: (await decOpt(encrypted.name, key)) ?? '',
		revisionDate: encrypted.revisionDate,
	};
}

// ---- RFC 6238 TOTP 2FA Generator --------------------------------------------------------------

const BASE32_NON_ASCII_WS_RE = /\s/;

export function base32Decode(input: string): Uint8Array {
	let bits = 0;
	let value = 0;
	let seen = 0;
	const out: number[] = [];
	const len = input.length;
	for (let i = 0; i < len; i++) {
		const c = input.charCodeAt(i);
		// Skip whitespace, '=', and '-' (matches /[\s=-]+/g)
		if (
			c === 32 ||
			c === 9 ||
			c === 10 ||
			c === 13 ||
			c === 11 ||
			c === 12 ||
			c === 61 ||
			c === 45 ||
			(c >= 128 && BASE32_NON_ASCII_WS_RE.test(input[i]))
		) {
			continue;
		}
		seen++;
		let idx: number;
		if (c >= 65 && c <= 90) {
			idx = c - 65;
		} else if (c >= 97 && c <= 122) {
			idx = c - 97;
		} else if (c >= 50 && c <= 55) {
			idx = c - 24;
		} else {
			throw new Error(`Invalid Base32 character: ${input[i].toUpperCase()}`);
		}
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			out.push((value >>> bits) & 0xff);
		}
	}
	if (seen === 0) {
		throw new Error('Empty Base32 secret');
	}
	return new Uint8Array(out);
}

function parseOtpAuth(
	secretOrUri: string,
	opts?: TotpOptions,
): {
	secret: string;
	algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512';
	digits: number;
	period: number;
} {
	let secret = secretOrUri.trim();
	let algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512' = opts?.algorithm ?? 'SHA-1';
	let digits = opts?.digits ?? 6;
	let period = opts?.period ?? 30;

	if (
		secret.length >= 10 &&
		(secret.charCodeAt(0) | 32) === 111 &&
		(secret.charCodeAt(1) | 32) === 116 &&
		(secret.charCodeAt(2) | 32) === 112 &&
		(secret.charCodeAt(3) | 32) === 97 &&
		(secret.charCodeAt(4) | 32) === 117 &&
		(secret.charCodeAt(5) | 32) === 116 &&
		(secret.charCodeAt(6) | 32) === 104 &&
		secret.charCodeAt(7) === 58 &&
		secret.charCodeAt(8) === 47 &&
		secret.charCodeAt(9) === 47
	) {
		const url = new URL(secret);
		const s = url.searchParams.get('secret');
		if (!s) throw new Error('otpauth URI is missing secret parameter');
		secret = s;
		const algoParam = url.searchParams.get('algorithm')?.toUpperCase();
		if (algoParam === 'SHA1' || algoParam === 'SHA-1') algorithm = 'SHA-1';
		else if (algoParam === 'SHA256' || algoParam === 'SHA-256')
			algorithm = 'SHA-256';
		else if (algoParam === 'SHA512' || algoParam === 'SHA-512')
			algorithm = 'SHA-512';
		const digitsParam = Number(url.searchParams.get('digits'));
		if (digitsParam === 6 || digitsParam === 8) digits = digitsParam;
		const periodParam = Number(url.searchParams.get('period'));
		if (Number.isInteger(periodParam) && periodParam > 0) period = periodParam;
	}

	return { secret, algorithm, digits, period };
}

/**
 * Pure WebCrypto RFC 6238 TOTP generator.
 * Supports SHA-1 / SHA-256 / SHA-512, 6 or 8 digits, configurable period (default 30s),
 * and both raw Base32 secrets and `otpauth://totp/...` URIs.
 */
export async function generateTotp(
	secretOrUri: string,
	nowMs: number = Date.now(),
	opts?: TotpOptions,
): Promise<TotpResult> {
	const { secret, algorithm, digits, period } = parseOtpAuth(secretOrUri, opts);
	if (digits !== 6 && digits !== 8) {
		throw new RangeError('TOTP digits must be 6 or 8');
	}
	if (!Number.isInteger(period) || period <= 0) {
		throw new RangeError('TOTP period must be a positive integer');
	}

	const keyBytes = base32Decode(secret);
	const nowSec = Math.floor(nowMs / 1000);
	const counter = Math.floor(nowSec / period);
	const remainingSeconds = period - (((nowSec % period) + period) % period);

	// 8-byte big-endian counter
	const counterBuf = new Uint8Array(8);
	const view = new DataView(counterBuf.buffer);
	view.setUint32(0, Math.floor(counter / 0x100000000), false);
	view.setUint32(4, counter >>> 0, false);

	const subtle = getSubtle();
	const hmacKey = await subtle.importKey(
		'raw',
		toArrayBuffer(keyBytes),
		{ name: 'HMAC', hash: algorithm },
		false,
		['sign'],
	);
	const digest = new Uint8Array(
		await subtle.sign('HMAC', hmacKey, toArrayBuffer(counterBuf)),
	);
	const offset = digest[digest.length - 1] & 0x0f;
	const binary =
		((digest[offset] & 0x7f) << 24) |
		((digest[offset + 1] & 0xff) << 16) |
		((digest[offset + 2] & 0xff) << 8) |
		(digest[offset + 3] & 0xff);
	const mod = 10 ** digits;
	const code = String(binary % mod).padStart(digits, '0');

	return { code, period, remainingSeconds, digits };
}

// ---- Cryptographically Secure Password & Passphrase Generator ---------------------------------

function nextRandomInt(
	buf: Uint32Array,
	cursor: { i: number },
	maxExclusive: number,
): number {
	if (maxExclusive <= 1) return 0;
	const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
	for (;;) {
		if (cursor.i >= buf.length) {
			globalThis.crypto.getRandomValues(buf);
			cursor.i = 0;
		}
		const val = buf[cursor.i++];
		if (val < limit) return val % maxExclusive;
	}
}

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const UPPER_UNAMBIGUOUS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const LOWER_UNAMBIGUOUS = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '0123456789';
const DIGITS_UNAMBIGUOUS = '23456789';
const SYMBOLS = '!@#$%^&*()-_=+[]{}|;:,.<>?';

export function generatePassword(opts: PasswordGeneratorOptions = {}): string {
	const rawLength = opts.length ?? 20;
	const length = Number.isFinite(rawLength)
		? Math.max(4, Math.min(128, Math.floor(rawLength)))
		: 20;
	const useUpper = opts.uppercase ?? true;
	const useLower = opts.lowercase ?? true;
	const useNumbers = opts.numbers ?? true;
	const useSymbols = opts.symbols ?? true;
	const avoidAmbiguous = opts.avoidAmbiguous ?? false;

	const pools: string[] = [];
	if (useUpper) pools.push(avoidAmbiguous ? UPPER_UNAMBIGUOUS : UPPER);
	if (useLower) pools.push(avoidAmbiguous ? LOWER_UNAMBIGUOUS : LOWER);
	if (useNumbers) pools.push(avoidAmbiguous ? DIGITS_UNAMBIGUOUS : DIGITS);
	if (useSymbols) pools.push(SYMBOLS);
	if (pools.length === 0) {
		pools.push(LOWER, DIGITS);
	}

	let combined = pools[0];
	for (let i = 1; i < pools.length; i++) combined += pools[i];
	const chars: string[] = [];
	const rngBuf = new Uint32Array(length * 2);
	globalThis.crypto.getRandomValues(rngBuf);
	const rngCursor = { i: 0 };

	// Guarantee at least one character from each enabled pool
	for (const pool of pools) {
		if (chars.length < length) {
			chars.push(pool[nextRandomInt(rngBuf, rngCursor, pool.length)]);
		}
	}
	while (chars.length < length) {
		chars.push(combined[nextRandomInt(rngBuf, rngCursor, combined.length)]);
	}

	// Unbiased Fisher-Yates shuffle
	for (let i = chars.length - 1; i > 0; i--) {
		const j = nextRandomInt(rngBuf, rngCursor, i + 1);
		const tmp = chars[i];
		chars[i] = chars[j];
		chars[j] = tmp;
	}
	let out = chars.length ? chars[0] : '';
	for (let i = 1; i < chars.length; i++) out += chars[i];
	return out;
}

const WORDLIST = [
	'acorn',
	'agate',
	'alder',
	'amber',
	'anchor',
	'anvil',
	'apple',
	'apron',
	'arbor',
	'arrow',
	'aspen',
	'atlas',
	'badge',
	'baker',
	'balsa',
	'banjo',
	'basil',
	'bayou',
	'beach',
	'berry',
	'birch',
	'bison',
	'blade',
	'bloom',
	'board',
	'bongo',
	'boxer',
	'braid',
	'bravo',
	'brick',
	'brook',
	'brush',
	'cabin',
	'cable',
	'cacao',
	'caddy',
	'camel',
	'canal',
	'canoe',
	'caper',
	'cargo',
	'cedar',
	'cello',
	'chalk',
	'charm',
	'chess',
	'chime',
	'cider',
	'cigar',
	'civic',
	'clamp',
	'cliff',
	'cloak',
	'clock',
	'cloud',
	'clover',
	'cobra',
	'comet',
	'coral',
	'crane',
	'crate',
	'creek',
	'crest',
	'crown',
	'crisp',
	'cubic',
	'daisy',
	'dance',
	'delta',
	'depot',
	'derby',
	'diner',
	'dingo',
	'disco',
	'diver',
	'dodge',
	'donor',
	'donut',
	'draft',
	'drake',
	'drift',
	'droid',
	'druid',
	'eagle',
	'earth',
	'ebony',
	'egret',
	'elbow',
	'elder',
	'ember',
	'epoch',
	'fable',
	'facet',
	'fairy',
	'falcon',
	'ferry',
	'fiber',
	'field',
	'finch',
	'fjord',
	'flame',
	'flask',
	'flint',
	'flora',
	'flute',
	'focus',
	'forge',
	'fossil',
	'frame',
	'frost',
	'fruit',
	'fudge',
	'gavel',
	'gecko',
	'ghost',
	'giant',
	'ginger',
	'glade',
	'gleam',
	'glide',
	'globe',
	'gnome',
	'goose',
	'grain',
	'grape',
	'graph',
	'gravy',
	'grove',
	'guava',
	'guide',
	'guild',
	'harbor',
	'haven',
	'hazel',
	'heath',
	'helix',
	'heron',
	'hiker',
	'hobby',
	'holly',
	'honey',
	'horse',
	'hound',
	'hover',
	'icicle',
	'igloo',
	'index',
	'indie',
	'inlet',
	'ivory',
	'jaunt',
	'jazzy',
	'jelly',
	'joker',
	'jolly',
	'joust',
	'jumbo',
	'kayak',
	'kebab',
	'ketch',
	'khaki',
	'kiosk',
	'koala',
	'krill',
	'label',
	'ladle',
	'lager',
	'lance',
	'larch',
	'laser',
	'latch',
	'laurel',
	'ledge',
	'lemon',
	'lemur',
	'lilac',
	'linen',
	'llama',
	'lobby',
	'lodge',
	'lotus',
	'lunar',
	'lyric',
	'macaw',
	'macro',
	'magic',
	'mango',
	'manor',
	'maple',
	'marsh',
	'mason',
	'medal',
	'melon',
	'merit',
	'metal',
	'metro',
	'mirth',
	'mocha',
	'modal',
	'moose',
	'moral',
	'mossy',
	'motel',
	'motor',
	'mound',
	'mouse',
	'mural',
	'music',
	'nacho',
	'naval',
	'nectar',
	'nexus',
	'noble',
	'nomad',
	'north',
	'novel',
	'nylon',
	'oasis',
	'ocean',
	'ochre',
	'olive',
	'omega',
	'onion',
	'opera',
	'optic',
	'orbit',
	'orchid',
	'otter',
	'outer',
	'ovary',
	'oxide',
	'ozone',
	'panda',
	'panel',
	'pansy',
	'paper',
	'parka',
	'pasta',
	'patch',
	'patio',
	'peach',
	'pearl',
	'pecan',
	'pedal',
	'penny',
	'perch',
	'petal',
	'piano',
	'pilot',
	'pinto',
	'piper',
	'pixel',
	'pizza',
	'plaid',
	'plank',
	'plaza',
	'plumb',
	'plume',
	'plush',
	'poise',
	'polar',
	'polka',
	'poppy',
	'porch',
	'pouch',
	'prism',
	'prize',
	'promo',
	'prose',
	'prowl',
	'prune',
	'pulse',
	'quail',
	'quark',
	'quart',
	'queen',
	'quest',
	'quilt',
	'quiver',
	'radar',
	'radio',
	'radish',
	'rally',
	'ranch',
	'rapid',
	'raven',
	'razor',
	'rebel',
	'reedy',
	'regal',
	'relay',
	'relic',
	'remix',
	'retro',
	'rhino',
	'ridge',
	'rifle',
	'rinse',
	'riser',
	'river',
	'roast',
	'robin',
	'robot',
	'rocky',
	'rodeo',
	'rogue',
	'roman',
	'roost',
	'rotor',
	'rouge',
	'round',
	'route',
	'rover',
	'royal',
	'rugby',
	'ruler',
	'rumba',
	'rural',
	'saber',
	'sable',
	'saffron',
	'salsa',
	'salvo',
	'samba',
	'sandy',
	'satin',
	'satyr',
	'sauce',
	'sauna',
	'savor',
	'scale',
	'scarf',
	'scent',
	'scone',
	'scoop',
	'scope',
	'score',
	'scout',
	'scrap',
	'scrub',
	'scuba',
	'sedan',
	'seedy',
	'segue',
	'serif',
	'serum',
	'shack',
	'shade',
	'shaft',
	'shake',
	'shale',
	'shall',
	'shame',
	'shank',
	'shape',
	'shard',
	'share',
	'shark',
	'sharp',
	'shave',
	'shawl',
	'sheaf',
	'shear',
	'sheen',
	'sheep',
	'sheer',
	'sheet',
	'shelf',
	'shell',
	'shift',
	'shine',
	'shiny',
	'shire',
	'shirk',
	'shirt',
	'shoal',
	'shock',
	'shore',
	'short',
	'shout',
	'shove',
	'shown',
	'shrub',
	'shrug',
	'shuck',
	'shunt',
	'sigma',
	'silky',
	'silly',
	'silo',
	'silver',
	'sinew',
	'siren',
	'skate',
	'skier',
	'skiff',
	'skill',
	'skimp',
	'skirt',
	'skull',
	'skunk',
	'slate',
	'sleek',
	'sleet',
	'slice',
	'slick',
	'slide',
	'slime',
	'sling',
	'slink',
	'slope',
	'sloth',
	'slump',
	'slurp',
	'smack',
	'small',
	'smart',
	'smash',
	'smear',
	'smelt',
	'smile',
	'smirk',
	'smite',
	'smith',
	'smock',
	'smoke',
	'snack',
	'snail',
	'snake',
	'snare',
	'snarl',
	'sneak',
	'snide',
	'sniff',
	'snipe',
	'snoop',
	'snore',
	'snort',
	'snout',
	'snowy',
	'snuck',
	'snuff',
	'soapy',
	'sober',
	'solar',
	'solid',
	'solve',
	'sonar',
	'sonic',
	'sooth',
	'sorry',
	'sound',
	'south',
	'space',
	'spade',
	'spank',
	'spare',
	'spark',
	'spasm',
	'spawn',
	'speak',
	'spear',
	'speck',
	'speed',
	'spell',
	'spend',
	'spent',
	'spice',
	'spicy',
	'spiel',
	'spike',
	'spill',
	'spine',
	'spiny',
	'spire',
	'spite',
	'splat',
	'split',
	'spoil',
	'spoke',
	'spoof',
	'spook',
	'spool',
	'spoon',
	'spore',
	'sport',
	'spout',
	'spray',
	'spree',
	'sprig',
	'spruce',
	'spud',
	'spume',
	'spurn',
	'spurt',
	'squad',
	'squat',
	'squib',
	'squid',
	'stack',
	'staff',
	'stage',
	'staid',
	'stain',
	'stair',
	'stake',
	'stale',
	'stalk',
	'stall',
	'stamp',
	'stand',
	'stank',
	'staph',
	'stare',
	'stark',
	'start',
	'stash',
	'state',
	'stave',
	'stead',
	'steak',
	'steal',
	'steam',
	'steed',
	'steel',
	'steep',
	'steer',
	'stein',
	'stern',
	'stick',
	'stiff',
	'still',
	'stilt',
	'sting',
	'stink',
	'stint',
	'stock',
	'stoic',
	'stoke',
	'stole',
	'stomp',
	'stone',
	'stony',
	'stood',
	'stool',
	'stoop',
	'store',
	'stork',
	'storm',
	'story',
	'stout',
	'stove',
	'strap',
	'straw',
	'stray',
	'strip',
	'strut',
	'stuck',
	'study',
	'stuff',
	'stump',
	'stung',
	'stunk',
	'stunt',
	'style',
	'suave',
	'sugar',
	'suite',
	'sulky',
	'sully',
	'sumac',
	'sunny',
	'super',
	'surer',
	'surge',
	'surly',
	'sushi',
	'swami',
	'swamp',
	'swank',
	'swarm',
	'swash',
	'swath',
	'swear',
	'sweat',
	'sweep',
	'sweet',
	'swell',
	'swept',
	'swift',
	'swill',
	'swine',
	'swing',
	'swirl',
	'swish',
	'swoon',
	'swoop',
	'sword',
	'swore',
	'sworn',
	'swung',
	'synod',
	'syrup',
	'tabby',
	'table',
	'taboo',
	'tacit',
	'tacky',
	'taffy',
	'taint',
	'taken',
	'taker',
	'tally',
	'talon',
	'tamer',
	'tango',
	'tangy',
	'taper',
	'tapir',
	'tardy',
	'tarot',
	'taste',
	'tasty',
	'tatty',
	'taunt',
	'tawny',
	'teach',
	'teary',
	'tease',
	'teddy',
	'teeth',
	'tempo',
	'tenet',
	'tenor',
	'tense',
	'tenth',
	'tepee',
	'tepid',
	'terra',
	'terse',
	'testy',
	'thank',
	'theft',
	'their',
	'theme',
	'there',
	'these',
	'thick',
	'thief',
	'thigh',
	'thing',
	'think',
	'third',
	'thong',
	'thorn',
	'those',
	'three',
	'threw',
	'throb',
	'throw',
	'thrum',
	'thumb',
	'thump',
	'thyme',
	'tiara',
	'tibia',
	'tidal',
	'tiger',
	'tight',
	'tilde',
	'timer',
	'timid',
	'tipsy',
	'titan',
	'tithe',
	'title',
	'toast',
	'today',
	'toddy',
	'token',
	'tonal',
	'tonga',
	'tonic',
	'tooth',
	'topaz',
	'topic',
	'torch',
	'torso',
	'torus',
	'total',
	'totem',
	'touch',
	'tough',
	'towel',
	'tower',
	'toxic',
	'toxin',
	'trace',
	'track',
	'tract',
	'trade',
	'trail',
	'train',
	'trait',
	'tramp',
	'trash',
	'trawl',
	'tread',
	'treat',
	'trend',
	'triad',
	'trial',
	'tribe',
	'trice',
	'trick',
	'tried',
	'tripe',
	'trite',
	'troll',
	'troop',
	'trope',
	'trout',
	'trove',
	'truce',
	'truck',
	'truer',
	'truly',
	'trump',
	'trunk',
	'truss',
	'trust',
	'truth',
	'tryst',
	'tubal',
	'tuber',
	'tulip',
	'tulle',
	'tumor',
	'tunic',
	'turbo',
	'tutor',
	'twang',
	'tweak',
	'tweed',
	'tweet',
	'twice',
	'twine',
	'twirl',
	'twist',
	'twixt',
	'tying',
	'udder',
	'ulcer',
	'ultra',
	'umbra',
	'uncle',
	'uncut',
	'under',
	'undid',
	'undue',
	'unfed',
	'unfit',
	'unify',
	'union',
	'unite',
	'unity',
	'unlit',
	'unmet',
	'unset',
	'untie',
	'until',
	'unwed',
	'unzip',
	'upper',
	'upset',
	'urban',
	'urine',
	'usage',
	'usher',
	'using',
	'usual',
	'usurp',
	'utile',
	'utter',
	'vague',
	'valet',
	'valid',
	'valor',
	'value',
	'valve',
	'vapid',
	'vapor',
	'vault',
	'vaunt',
	'vegan',
	'venom',
	'venue',
	'verge',
	'verse',
	'verso',
	'verve',
	'vicar',
	'video',
	'vigil',
	'vigor',
	'villa',
	'vinyl',
	'viola',
	'viper',
	'viral',
	'virus',
	'visit',
	'visor',
	'vista',
	'vital',
	'vivid',
	'vixen',
	'vocal',
	'vodka',
	'vogue',
	'voice',
	'voila',
	'vomit',
	'voter',
	'vouch',
	'vowel',
	'vying',
	'wacky',
	'wafer',
	'wager',
	'wagon',
	'waist',
	'waive',
	'waltz',
	'warty',
	'waste',
	'watch',
	'water',
	'waver',
	'waxen',
	'weary',
	'weave',
	'wedge',
	'weedy',
	'weigh',
	'weird',
	'welch',
	'welsh',
	'wench',
	'whack',
	'whale',
	'wharf',
	'wheat',
	'wheel',
	'whelp',
	'where',
	'which',
	'whiff',
	'while',
	'whine',
	'whiny',
	'whirl',
	'whisk',
	'white',
	'whole',
	'whoop',
	'whose',
	'widen',
	'wider',
	'widow',
	'width',
	'wield',
	'wight',
	'willy',
	'wimpy',
	'wince',
	'winch',
	'windy',
	'wiser',
	'wispy',
	'witch',
	'witty',
	'woken',
	'woman',
	'women',
	'woody',
	'wooer',
	'wooly',
	'woozy',
	'wordy',
	'world',
	'worry',
	'worse',
	'worst',
	'worth',
	'would',
	'wound',
	'woven',
	'wrack',
	'wrath',
	'wreak',
	'wreck',
	'wrest',
	'wring',
	'wrist',
	'write',
	'wrong',
	'wrote',
	'wrung',
	'wryly',
	'yacht',
	'yearn',
	'yeast',
	'yield',
	'young',
	'youth',
	'zebra',
	'zesty',
	'zonal',
];

export function generatePassphrase(
	opts: PassphraseGeneratorOptions = {},
): string {
	const rawWords = opts.words ?? 5;
	const count = Number.isFinite(rawWords)
		? Math.max(3, Math.min(12, Math.floor(rawWords)))
		: 5;
	const separator = opts.separator ?? '-';
	const capitalize = opts.capitalize ?? true;
	const includeNumber = opts.includeNumber ?? true;

	const rngBuf = new Uint32Array(count + 4);
	globalThis.crypto.getRandomValues(rngBuf);
	const rngCursor = { i: 0 };
	const chosen: string[] = [];
	for (let i = 0; i < count; i++) {
		let word = WORDLIST[nextRandomInt(rngBuf, rngCursor, WORDLIST.length)];
		if (capitalize) {
			word = word[0].toUpperCase() + word.slice(1);
		}
		chosen.push(word);
	}
	if (includeNumber) {
		const idx = nextRandomInt(rngBuf, rngCursor, chosen.length);
		chosen[idx] = `${chosen[idx]}${nextRandomInt(rngBuf, rngCursor, 10)}`;
	}
	if (!chosen.length) return '';
	let out = chosen[0];
	for (let i = 1; i < chosen.length; i++) out += separator + chosen[i];
	return out;
}

export function evaluatePasswordStrength(password: string): {
	score: number;
	label: 'weak' | 'fair' | 'good' | 'strong';
} {
	const len = password.length;
	if (len === 0) return { score: 0, label: 'weak' };
	let hasLower = false;
	let hasUpper = false;
	let hasDigit = false;
	let hasOther = false;
	let loMask = 0;
	let hiMask = 0;
	let m2 = 0;
	let m3 = 0;
	let uniqueChars = 0;
	let nonAscii = false;
	for (let i = 0; i < len; i++) {
		const c = password.charCodeAt(i);
		if (c >= 128) {
			nonAscii = true;
			hasOther = true;
			continue;
		}
		if (c >= 97 && c <= 122) hasLower = true;
		else if (c >= 65 && c <= 90) hasUpper = true;
		else if (c >= 48 && c <= 57) hasDigit = true;
		else hasOther = true;
		if (!nonAscii) {
			if (c < 32) {
				const bit = 1 << c;
				if ((loMask & bit) === 0) {
					loMask |= bit;
					uniqueChars++;
				}
			} else if (c < 64) {
				const bit = 1 << (c - 32);
				if ((hiMask & bit) === 0) {
					hiMask |= bit;
					uniqueChars++;
				}
			} else if (c < 96) {
				const bit = 1 << (c - 64);
				if ((m2 & bit) === 0) {
					m2 |= bit;
					uniqueChars++;
				}
			} else {
				const bit = 1 << (c - 96);
				if ((m3 & bit) === 0) {
					m3 |= bit;
					uniqueChars++;
				}
			}
		}
	}
	if (nonAscii) uniqueChars = new Set(password).size;
	const charset =
		(hasLower ? 26 : 0) +
		(hasUpper ? 26 : 0) +
		(hasDigit ? 10 : 0) +
		(hasOther ? 32 : 0);
	const entropy =
		len *
		Math.log2(Math.max(charset, 1)) *
		Math.min(1, uniqueChars / Math.min(len, 8));
	const score = Math.max(0, Math.min(100, Math.round((entropy / 85) * 100)));
	const label =
		score < 35 ? 'weak' : score < 60 ? 'fair' : score < 80 ? 'good' : 'strong';
	return { score, label };
}

export const VaultCrypto = {
	deriveMasterKey,
	deriveMasterPasswordHash,
	stretchMasterKey,
	generateSymmetricKey,
	symmetricKeyFromBytes,
	zeroKey,
	encryptBytes,
	decryptBytes,
	encryptString,
	decryptString,
	wrapSymmetricKey,
	unwrapSymmetricKey,
	encryptCipher,
	decryptCipher,
	encryptFolder,
	decryptFolder,
	base32Decode,
	generateTotp,
	generatePassword,
	generatePassphrase,
	evaluatePasswordStrength,
	bytesToBase64,
	base64ToBytes,
};
