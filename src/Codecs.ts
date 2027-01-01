// the three parts the codecs use, not the whole library: every realm that
// loads the bundle (each proxied frame) evaluates what is imported, and the
// rest (SHA-3, RIPEMD, TripleDES, Blowfish, ...) was about 100 KB of heap
import AES from 'crypto-js/aes';
import CryptoJS from 'crypto-js/core';
import Utf8 from 'crypto-js/enc-utf8';
import EvpKDF from 'crypto-js/evpkdf';
import OpenSSL from 'crypto-js/format-openssl';
import MD5 from 'crypto-js/md5';
import { encodeBase64 } from './base64';
import { openText, sealText } from './wasm/codec';
import { generateKey, keyHalves, validKey } from './xorWire';

const encodeChar = '$';
const isValidCode = (c: number) =>
	(c >= 48 && c <= 57) ||
	(c >= 65 && c <= 90) ||
	(c >= 97 && c <= 122) ||
	c === 45 ||
	c === 95 ||
	c === 126 ||
	c === 58;

export function validCodecURI(uri: string) {
	for (let i = 0; i < uri.length; i++) {
		if (!isValidCode(uri.charCodeAt(i))) {
			return false;
		}
	}
	return true;
}

const HEX_CHARS = '0123456789abcdef';
const ASCII_ENC: (string | undefined)[] = new Array(128);
for (let c = 0; c < 128; c++) {
	if (!isValidCode(c)) {
		ASCII_ENC[c] = encodeChar + HEX_CHARS[c >> 4] + HEX_CHARS[c & 15];
	}
}

const CODEC_URI_NEEDS_ESC_RE = /[^0-9A-Za-z\-_~:]/;
const CODEC_URI_ESC_RE = /[^0-9A-Za-z\-_~:]/g;
const NON_ASCII_RE = /[\u0080-\uffff]/;

export function encodeCodecURI(input: string) {
	const len = input.length;
	if (len >= 128) {
		if (!CODEC_URI_NEEDS_ESC_RE.test(input)) return input;
		return input.replace(CODEC_URI_ESC_RE, (ch) => {
			const code = ch.charCodeAt(0);
			if (code < 128) return ASCII_ENC[code]!;
			return (
				encodeChar +
				(code < 256
					? HEX_CHARS[code >> 4] + HEX_CHARS[code & 15]
					: 'u' + code.toString(16).padStart(4, '0'))
			);
		});
	}
	let result = '';
	let runStart = 0;
	for (let i = 0; i < len; i++) {
		const code = input.charCodeAt(i);
		if (code < 128) {
			const esc = ASCII_ENC[code];
			if (esc !== undefined) {
				if (i > runStart) result += input.slice(runStart, i);
				result += esc;
				runStart = i + 1;
			}
		} else {
			if (i > runStart) result += input.slice(runStart, i);
			result +=
				encodeChar +
				(code < 256
					? HEX_CHARS[code >> 4] + HEX_CHARS[code & 15]
					: 'u' + code.toString(16).padStart(4, '0'));
			runStart = i + 1;
		}
	}
	if (runStart === 0) return input;
	if (runStart < len) result += input.slice(runStart);
	return result;
}

function hexVal(code: number): number {
	if (code >= 48 && code <= 57) return code - 48;
	if (code >= 65 && code <= 70) return code - 55;
	if (code >= 97 && code <= 102) return code - 87;
	return -1;
}

export function decodeCodecURI(uri: string) {
	let at = uri.indexOf(encodeChar);
	if (at === -1) return uri;
	let result = '';
	let runStart = 0;
	const len = uri.length;
	while (at !== -1) {
		if (at > runStart) result += uri.slice(runStart, at);
		if (at + 5 < len && uri.charCodeAt(at + 1) === 117) {
			const h0 = hexVal(uri.charCodeAt(at + 2));
			const h1 = hexVal(uri.charCodeAt(at + 3));
			const h2 = hexVal(uri.charCodeAt(at + 4));
			const h3 = hexVal(uri.charCodeAt(at + 5));
			if (h0 >= 0 && h1 >= 0 && h2 >= 0 && h3 >= 0) {
				result += String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
				runStart = at + 6;
				at = uri.indexOf(encodeChar, runStart);
				continue;
			}
		}
		if (at + 2 < len) {
			const hi = hexVal(uri.charCodeAt(at + 1));
			const lo = hexVal(uri.charCodeAt(at + 2));
			if (hi >= 0 && lo >= 0) {
				result += String.fromCharCode((hi << 4) | lo);
				runStart = at + 3;
				at = uri.indexOf(encodeChar, runStart);
				continue;
			}
		}
		result += encodeChar;
		runStart = at + 1;
		at = uri.indexOf(encodeChar, runStart);
	}
	if (runStart < len) result += uri.slice(runStart);
	return result;
}

export default class GenericCodec {
	key: string;
	constructor(key: string) {
		this.key = key;
	}
	static generateKey(): string {
		return '';
	}
	encode(input: string): string {
		return encodeCodecURI(input);
	}
	/**
	 * `input` encoded to the same text every time: a link route's
	 * (src/visited.ts), which the browser's history is asked for by its
	 * exact URL. Every codec decodes it with `decode`.
	 */
	encodeStable(input: string): string {
		return this.encode(input);
	}
	decode(input: string): string {
		input = decodeCodecURI(input);
		return input;
	}
}

/**
 * The xor codec (docs/codec.md, src/xorWire.ts): every byte of the URL
 * XORed with a stream drawn from the key, in the URL-safe base64 alphabet.
 * The key is 16 hex digits, the stream's two halves. Sealed and opened in
 * the codec module where the realm has one (src/wasm/codec.ts), in
 * JavaScript otherwise: the same text either way.
 */
export class XORCodec extends GenericCodec {
	readonly #a: number;
	readonly #b: number;
	constructor(key: string) {
		super(key);
		[this.#a, this.#b] = keyHalves(key);
	}
	static generateKey(): string {
		return generateKey();
	}
	/** whether `key` is one generateKey makes (a key of the codec before this one is not) */
	static validKey(key: unknown): key is string {
		return validKey(key);
	}
	encode(input: string): string {
		return sealText(input, this.#a, this.#b);
	}
	/** the text `input` seals; empty for what is no seal, so nothing reads a URL out of it */
	decode(input: string): string {
		return openText(input, this.#a, this.#b) ?? '';
	}
}

export class AESCodec extends GenericCodec {
	#derived = new Map<
		string,
		{ key: CryptoJS.lib.WordArray; iv: CryptoJS.lib.WordArray }
	>();
	static generateKey(): string {
		return Math.random().toString(36).slice(2);
	}
	#keyForSalt(salt: CryptoJS.lib.WordArray) {
		const saltKey = `${salt.words[0]},${salt.words[1]}`;
		let entry = this.#derived.get(saltKey);
		if (entry) return entry;
		const derived = EvpKDF(this.key, salt, { keySize: 12, iterations: 1 });
		entry = {
			key: CryptoJS.lib.WordArray.create(derived.words.slice(0, 8), 32),
			iv: CryptoJS.lib.WordArray.create(derived.words.slice(8, 12), 16),
		};
		if (this.#derived.size >= 256) {
			let drop = 32;
			for (const oldest of this.#derived.keys()) {
				this.#derived.delete(oldest);
				if (--drop === 0) break;
			}
		}
		this.#derived.set(saltKey, entry);
		return entry;
	}
	encode(input: string): string {
		const result = AES.encrypt(input, this.key).toString();
		return encodeCodecURI(result);
	}
	// (the salt, random for `encode`, is the input's own: equal inputs
	// read equal, which is all a link route shows and what it is for)
	encodeStable(input: string): string {
		const salt = MD5(`${this.key}\n${input}`);
		salt.sigBytes = 8;
		salt.clamp();
		const { key, iv } = this.#keyForSalt(salt);
		const encrypted = AES.encrypt(input, key, { iv });
		encrypted.salt = salt;
		return encodeCodecURI(encrypted.toString());
	}
	decode(input: string): string {
		input = decodeCodecURI(input);
		const params = OpenSSL.parse(input);
		if (params.salt) {
			const { key, iv } = this.#keyForSalt(params.salt);
			return AES.decrypt(params, key, { iv }).toString(Utf8);
		}
		return AES.decrypt(params, this.key).toString(Utf8);
	}
}

let b64Encoder: TextEncoder | undefined;
let b64Decoder: TextDecoder | undefined;

function isAscii(s: string): boolean {
	if (s.length >= 128) return !NON_ASCII_RE.test(s);
	for (let i = 0; i < s.length; i++) {
		if (s.charCodeAt(i) > 0x7f) return false;
	}
	return true;
}

function base64ToUtf8(b64: string): string {
	const bin = atob(b64);
	if (isAscii(bin)) return bin;
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return (b64Decoder ??= new TextDecoder()).decode(bytes);
}

export class Base64Codec {
	key: string;
	constructor(key: string) {
		this.key = key;
	}
	static generateKey(): string {
		return '';
	}
	encode(input: string): string {
		const b64 = isAscii(input)
			? btoa(input)
			: encodeBase64((b64Encoder ??= new TextEncoder()).encode(input));
		return encodeCodecURI(b64);
	}
	encodeStable(input: string): string {
		return this.encode(input);
	}
	decode(input: string): string {
		return base64ToUtf8(decodeCodecURI(input));
	}
}
