// The siv codec (docs/codec.md, "The siv codec"): routes the host's server
// cannot read. The xor codec keeps a route from showing its URL, but its
// stream is the same for every URL under a key, so one URL a reader knows
// or guesses (every route starts with `https://`) gives the stream back for
// the others, and a server that sees a few routes reads them. A Tor-mode
// route that reaches the server (a request no service worker answers: a
// forced reload, a document no worker controls) must tell it nothing, so
// its routes are encrypted: deterministic authenticated encryption, the SIV
// construction (RFC 5297) with HMAC-SHA-256 as its PRF.
//
// The text's bytes (xorWire's, so any string comes back as it was) are
// padded to a multiple of 16 (0x80, then zeros: a route shows its length
// only to that); the IV is the first 16 bytes of their HMAC under the first
// half of the key, and they are encrypted with AES-256 in CTR mode from that
// IV (its last 32 bits counting the blocks) under the second half; the seal
// is the IV and the ciphertext in the URL-safe base64 alphabet. The same
// text is the same seal (a route stays one URL to the browser's caches, as
// under xor), two texts share no stream, and a seal whose IV does not match
// what it opens to is no seal.
//
// The key (64 random bytes, 128 hex digits) is drawn in the service worker
// and kept in its database like any codec's, and the proxied realms get it
// with their config; nothing sent to the host carries it. crypto-js and
// this file are in the full inject bundles only, as the aes and base64
// codecs' crypto-js is: the light ones take ./sivCodecStub.ts for it
// (build.js), and the service worker never hands them to a document or a
// worker of this codec (src/routeURL.ts cryptoInject).
import AES from 'crypto-js/aes';
import CryptoJS from 'crypto-js/core';
import HmacSHA256 from 'crypto-js/hmac-sha256';
import GenericCodec from './Codecs';
import { base64, bytesOf, textOf, unbase64 } from './xorWire';

// (AES and HmacSHA256 are imported for the algorithms they register)
void AES;
void HmacSHA256;

/** `bytes` as crypto-js's big-endian words */
function wordsOf(bytes: Uint8Array): CryptoJS.lib.WordArray {
	const len = bytes.length;
	const words = new Array<number>((len + 3) >>> 2);
	const full = len & ~3;
	let wi = 0;
	for (let at = 0; at < full; at += 4)
		words[wi++] =
			(bytes[at] << 24) |
			(bytes[at + 1] << 16) |
			(bytes[at + 2] << 8) |
			bytes[at + 3];
	if (full < len) {
		const rem = len - full;
		let tail = bytes[full] << 24;
		if (rem > 1) tail |= bytes[full + 1] << 16;
		if (rem > 2) tail |= bytes[full + 2] << 8;
		words[wi] = tail;
	}
	return CryptoJS.lib.WordArray.create(words, len);
}

/** the bytes of the synthetic IV, which leads a seal, and of a block */
const SIV_BYTES = 16;

const HEX_LUT: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LUT[i] = '0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;
const VALID_KEY_RE = /^[0-9a-f]{128}$/;

/** crypto-js's AES as its modes use it: one block of four words encrypted where it stands */
interface BlockEncryptor {
	encryptBlock(words: number[], offset: number): void;
}

interface HmacInstance {
	reset(): void;
	finalize(message: CryptoJS.lib.WordArray): CryptoJS.lib.WordArray;
}

export class SIVCodec extends GenericCodec {
	#keys?: { hmac: HmacInstance; block: BlockEncryptor };
	static generateKey(): string {
		const bytes = new Uint8Array(64);
		crypto.getRandomValues(bytes);
		let key = '';
		for (let i = 0; i < 64; i++) {
			key += HEX_LUT[bytes[i]];
		}
		return key;
	}
	/** whether `key` is one generateKey makes: 128 lower-case hex digits */
	static validKey(key: unknown): key is string {
		return typeof key === 'string' && VALID_KEY_RE.test(key);
	}
	/** the key's halves, made at the first seal */
	#made() {
		return (this.#keys ??= {
			hmac: CryptoJS.algo.HMAC.create(
				CryptoJS.algo.SHA256,
				CryptoJS.enc.Hex.parse(this.key.slice(0, 64)),
			) as unknown as HmacInstance,
			block: CryptoJS.algo.AES.createEncryptor(
				CryptoJS.enc.Hex.parse(this.key.slice(64, 128)),
			) as unknown as BlockEncryptor,
		});
	}
	/** the synthetic IV of the padded text `bytes` */
	#iv(bytes: Uint8Array): Uint8Array {
		const hmac = this.#made().hmac;
		hmac.reset();
		const mac = hmac.finalize(wordsOf(bytes)).words;
		const iv = new Uint8Array(SIV_BYTES);
		const w0 = mac[0];
		const w1 = mac[1];
		const w2 = mac[2];
		const w3 = mac[3];
		iv[0] = w0 >>> 24;
		iv[1] = (w0 >>> 16) & 0xff;
		iv[2] = (w0 >>> 8) & 0xff;
		iv[3] = w0 & 0xff;
		iv[4] = w1 >>> 24;
		iv[5] = (w1 >>> 16) & 0xff;
		iv[6] = (w1 >>> 8) & 0xff;
		iv[7] = w1 & 0xff;
		iv[8] = w2 >>> 24;
		iv[9] = (w2 >>> 16) & 0xff;
		iv[10] = (w2 >>> 8) & 0xff;
		iv[11] = w2 & 0xff;
		iv[12] = w3 >>> 24;
		iv[13] = (w3 >>> 16) & 0xff;
		iv[14] = (w3 >>> 8) & 0xff;
		iv[15] = w3 & 0xff;
		return iv;
	}
	/** `bytes` encrypted in CTR mode from `iv` into `out` at `outOffset` (or decrypted: it is its own inverse) */
	#cryptInto(
		bytes: Uint8Array,
		iv: Uint8Array,
		out: Uint8Array,
		outOffset: number,
	): void {
		const { block } = this.#made();
		const start = wordsOf(iv).words;
		const s0 = start[0];
		const s1 = start[1];
		const s2 = start[2];
		const s3 = start[3];
		const counter = [0, 0, 0, 0];
		const len = bytes.length;
		for (let at = 0; at < len; at += SIV_BYTES) {
			counter[0] = s0;
			counter[1] = s1;
			counter[2] = s2;
			counter[3] = (s3 + (at >>> 4)) | 0;
			block.encryptBlock(counter, 0);
			const dst = outOffset + at;
			const w0 = counter[0];
			const w1 = counter[1];
			const w2 = counter[2];
			const w3 = counter[3];
			out[dst] = bytes[at] ^ (w0 >>> 24);
			out[dst + 1] = bytes[at + 1] ^ ((w0 >>> 16) & 0xff);
			out[dst + 2] = bytes[at + 2] ^ ((w0 >>> 8) & 0xff);
			out[dst + 3] = bytes[at + 3] ^ (w0 & 0xff);
			out[dst + 4] = bytes[at + 4] ^ (w1 >>> 24);
			out[dst + 5] = bytes[at + 5] ^ ((w1 >>> 16) & 0xff);
			out[dst + 6] = bytes[at + 6] ^ ((w1 >>> 8) & 0xff);
			out[dst + 7] = bytes[at + 7] ^ (w1 & 0xff);
			out[dst + 8] = bytes[at + 8] ^ (w2 >>> 24);
			out[dst + 9] = bytes[at + 9] ^ ((w2 >>> 16) & 0xff);
			out[dst + 10] = bytes[at + 10] ^ ((w2 >>> 8) & 0xff);
			out[dst + 11] = bytes[at + 11] ^ (w2 & 0xff);
			out[dst + 12] = bytes[at + 12] ^ (w3 >>> 24);
			out[dst + 13] = bytes[at + 13] ^ ((w3 >>> 16) & 0xff);
			out[dst + 14] = bytes[at + 14] ^ ((w3 >>> 8) & 0xff);
			out[dst + 15] = bytes[at + 15] ^ (w3 & 0xff);
		}
	}
	encode(input: string): string {
		const bytes = bytesOf(input);
		const padded = new Uint8Array((bytes.length & ~15) + SIV_BYTES);
		padded.set(bytes);
		padded[bytes.length] = 0x80;
		const iv = this.#iv(padded);
		const sealed = new Uint8Array(SIV_BYTES + padded.length);
		sealed.set(iv);
		this.#cryptInto(padded, iv, sealed, SIV_BYTES);
		return base64(sealed);
	}
	/** the text `input` seals; empty for what is no seal, so nothing reads a URL out of it */
	decode(input: string): string {
		const bytes = unbase64(input);
		if (!bytes || bytes.length < 2 * SIV_BYTES || bytes.length % SIV_BYTES)
			return '';
		const iv = bytes.subarray(0, SIV_BYTES);
		const padded = new Uint8Array(bytes.length - SIV_BYTES);
		this.#cryptInto(bytes.subarray(SIV_BYTES), iv, padded, 0);
		const check = this.#iv(padded);
		let differs = 0;
		for (let at = 0; at < SIV_BYTES; at++) differs |= check[at] ^ iv[at];
		if (differs) return '';
		let end = padded.length - 1;
		while (end > 0 && padded[end] === 0) end--;
		if (padded[end] !== 0x80) return '';
		return textOf(padded.subarray(0, end)) ?? '';
	}
}
