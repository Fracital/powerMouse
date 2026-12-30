// the three parts the codecs use, not the whole library: every realm that
// loads the bundle (each proxied frame) evaluates what is imported, and the
// rest (SHA-3, RIPEMD, TripleDES, Blowfish, ...) was about 100 KB of heap
import AES from 'crypto-js/aes';
import Base64 from 'crypto-js/enc-base64';
import Utf8 from 'crypto-js/enc-utf8';
import MD5 from 'crypto-js/md5';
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

export function encodeCodecURI(input: string) {
	let result = '';
	let runStart = 0;
	const len = input.length;
	for (let i = 0; i < len; i++) {
		const code = input.charCodeAt(i);
		if (!isValidCode(code)) {
			if (i > runStart) result += input.slice(runStart, i);
			result +=
				encodeChar +
				(code < 256
					? HEX_CHARS[code >> 4] + HEX_CHARS[code & 15]
					: code.toString(16));
			runStart = i + 1;
		}
	}
	if (runStart === 0) return input;
	if (runStart < len) result += input.slice(runStart);
	return result;
}

export function decodeCodecURI(uri: string) {
	let at = uri.indexOf(encodeChar);
	if (at === -1) return uri;
	let result = '';
	let runStart = 0;
	const len = uri.length;
	while (at !== -1) {
		if (at > runStart) result += uri.slice(runStart, at);
		const hex = uri.slice(at + 1, at + 3);
		const code = hex.length === 2 ? parseInt(hex, 16) : Number.NaN;
		if (Number.isFinite(code) && /^[0-9a-fA-F]{2}$/.test(hex)) {
			result += String.fromCharCode(code);
			runStart = at + 3;
		} else {
			result += encodeChar;
			runStart = at + 1;
		}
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
	static generateKey(): string {
		return Math.random().toString(36).slice(2);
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
		return encodeCodecURI(AES.encrypt(input, this.key, { salt }).toString());
	}
	decode(input: string): string {
		input = decodeCodecURI(input);
		return AES.decrypt(input, this.key).toString(Utf8);
	}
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
		return encodeCodecURI(Base64.stringify(Utf8.parse(input)));
	}
	encodeStable(input: string): string {
		return this.encode(input);
	}
	decode(input: string): string {
		input = decodeCodecURI(input);
		return Utf8.stringify(Base64.parse(input));
	}
}
