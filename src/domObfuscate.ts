// Per-session deterministic, reversible DOM identifier and CSS selector
// obfuscation (ControllerInit.obfuscateDom). Shared by the service worker
// (external stylesheets) and the deferred document part (DOM hooks, <style>,
// CSSOM, queries, and built-in adblock cosmetic rules).
//
// Top-level code reads no browser globals (build.js DEFERRED_FILES rule).

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const CACHE_LIMIT = 16384;
const SEL_CACHE_LIMIT = 4096;
const KEY_CACHE_LIMIT = 8;
const EMPTY_FILTERS: DynamicAttrFilter[] = [];
function formatCssQuoted(value: string, quote: '"' | "'"): string {
	const qCode = quote === '"' ? 34 : 39;
	const len = value.length;
	let out = quote;
	let last = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c === 92 || c === qCode) {
			out += value.slice(last, i) + (c === 92 ? '\\\\' : `\\${quote}`);
			last = i + 1;
		}
	}
	return last === 0
		? `${quote}${value}${quote}`
		: `${out}${value.slice(last)}${quote}`;
}

interface KeyState {
	bytes: number[];
	keyHash: number;
	prefix: string;
	p0: number;
	p1: number;
	obfCache: Map<string, string>;
	deobfCache: Map<string, string | null>;
	tagObfCache: Map<string, string>;
	tagDeobfCache: Map<string, string>;
	clsObfCache: Map<string, string>;
	clsDeobfCache: Map<string, string>;
	attrObfCache: Map<string, string>;
	attrDeobfCache: Map<string, string>;
	selCache: Map<string, string>;
	deobfSelCache: Map<string, string>;
	dynSelCache: Map<string, { selector: string; filters: DynamicAttrFilter[] }>;
}

// Reusable scratch buffers (lazily allocated so top-level code reads no browser
// globals per build.js DEFERRED_FILES).
let scratchPlain: Uint8Array | null = null;
let scratchPayload: Uint8Array | null = null;
let scratchRaw: Uint8Array | null = null;

function ensureScratch(current: Uint8Array | null, need: number): Uint8Array {
	if (current && current.length >= need) return current;
	let cap = 256;
	while (cap < need) cap <<= 1;
	return new Uint8Array(cap);
}

// Multi-key LRU cache (lazily allocated so top-level code reads no browser
// globals per build.js DEFERRED_FILES). Supports multiple concurrent tabs
// sharing one service worker or rewriteWorker without wiping each other's caches.
let keyStates: Map<string, KeyState> | null = null;
let lastKey = '';
let lastPrefix = '';
let lastState: KeyState | null = null;

function evictOldest<K, V>(map: Map<K, V>, limit: number): void {
	if (map.size < limit) return;
	// Drop oldest ~25% in one sweep to avoid cliff-clearing hot entries.
	const drop = limit >>> 2;
	let removed = 0;
	for (const k of map.keys()) {
		map.delete(k);
		if (++removed >= drop) break;
	}
}

function keyState(key: string, markerPrefix = ''): KeyState {
	if (lastState && lastKey === key && lastPrefix === markerPrefix)
		return lastState;
	if (!keyStates) keyStates = new Map();
	const stateKey = markerPrefix ? `${key}\0${markerPrefix}` : key;
	const existing = keyStates.get(stateKey);
	if (existing) {
		lastKey = key;
		lastPrefix = markerPrefix;
		lastState = existing;
		return existing;
	}
	const pairCount = key.length >> 1;
	const out = new Array<number>(pairCount);
	for (let p = 0; p < pairCount; p++) {
		const i = p << 1;
		const c0 = key.charCodeAt(i);
		const c1 = key.charCodeAt(i + 1);
		const hi =
			c0 >= 48 && c0 <= 57
				? c0 - 48
				: (c0 | 32) >= 97 && (c0 | 32) <= 102
					? (c0 | 32) - 87
					: -1;
		const lo =
			c1 >= 48 && c1 <= 57
				? c1 - 48
				: (c1 | 32) >= 97 && (c1 | 32) <= 102
					? (c1 | 32) - 87
					: -1;
		if (hi >= 0 && lo >= 0) {
			out[p] = (hi << 4) | lo;
		} else {
			const byte = parseInt(key.slice(i, i + 2), 16);
			out[p] = Number.isNaN(byte) ? c0 & 0xff : byte;
		}
	}
	if (!out.length) out.push(0x5a, 0xa5, 0x3c, 0xc3);
	const a = 97 + (out[0]! % 26);
	const b = 97 + ((out[1] ?? 13) % 26);
	let keyHash = 0x811c9dc5;
	for (let i = 0; i < out.length; i++) {
		keyHash ^= out[i]!;
		keyHash = Math.imul(keyHash, 0x01000193);
	}
	const state: KeyState = {
		bytes: out,
		keyHash,
		prefix: String.fromCharCode(a, b),
		p0: a,
		p1: b,
		obfCache: new Map(),
		deobfCache: new Map(),
		tagObfCache: new Map(),
		tagDeobfCache: new Map(),
		clsObfCache: new Map(),
		clsDeobfCache: new Map(),
		attrObfCache: new Map(),
		attrDeobfCache: new Map(),
		selCache: new Map(),
		deobfSelCache: new Map(),
		dynSelCache: new Map(),
	};
	if (keyStates.size >= KEY_CACHE_LIMIT) {
		const oldest = keyStates.keys().next().value;
		if (oldest !== undefined) keyStates.delete(oldest);
	}
	keyStates.set(stateKey, state);
	lastKey = key;
	lastPrefix = markerPrefix;
	lastState = state;
	return state;
}

let utf8Encoder: TextEncoder | null | undefined;
let utf8Decoder: TextDecoder | null | undefined;

function getUtf8Encoder(): TextEncoder | null {
	if (utf8Encoder !== undefined) return utf8Encoder;
	utf8Encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;
	return utf8Encoder;
}

function getUtf8Decoder(): TextDecoder | null {
	if (utf8Decoder !== undefined) return utf8Decoder;
	utf8Decoder =
		typeof TextDecoder === 'function'
			? new TextDecoder('utf-8', { fatal: true })
			: null;
	return utf8Decoder;
}

function utf8EncodeInto(text: string): { buf: Uint8Array; len: number } {
	const n = text.length;
	scratchPlain = ensureScratch(scratchPlain, n * 3);
	const buf = scratchPlain;
	const enc = getUtf8Encoder();
	if (enc !== null) {
		const res = enc.encodeInto(text, buf);
		return { buf, len: res.written ?? 0 };
	}
	let len = 0;
	for (let i = 0; i < n; i++) {
		let cp = text.charCodeAt(i);
		if (cp < 0x80) {
			buf[len++] = cp;
			continue;
		}
		if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < n) {
			const lo = text.charCodeAt(i + 1);
			if (lo >= 0xdc00 && lo <= 0xdfff) {
				cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
				i++;
			}
		}
		if (cp < 0x800) {
			buf[len++] = 0xc0 | (cp >> 6);
			buf[len++] = 0x80 | (cp & 0x3f);
		} else if (cp < 0x10000) {
			buf[len++] = 0xe0 | (cp >> 12);
			buf[len++] = 0x80 | ((cp >> 6) & 0x3f);
			buf[len++] = 0x80 | (cp & 0x3f);
		} else {
			buf[len++] = 0xf0 | (cp >> 18);
			buf[len++] = 0x80 | ((cp >> 12) & 0x3f);
			buf[len++] = 0x80 | ((cp >> 6) & 0x3f);
			buf[len++] = 0x80 | (cp & 0x3f);
		}
	}
	return { buf, len };
}

function utf8DecodeSlice(bytes: Uint8Array, length: number): string | null {
	const dec = getUtf8Decoder();
	if (dec !== null) {
		try {
			return dec.decode(bytes.subarray(0, length));
		} catch {
			return null;
		}
	}
	let out = '';
	for (let i = 0; i < length;) {
		const b0 = bytes[i++]!;
		if (b0 < 0x80) {
			out += String.fromCharCode(b0);
		} else if ((b0 & 0xe0) === 0xc0) {
			if (i >= length) return null;
			const b1 = bytes[i++]!;
			if ((b1 & 0xc0) !== 0x80) return null;
			out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
		} else if ((b0 & 0xf0) === 0xe0) {
			if (i + 1 >= length) return null;
			const b1 = bytes[i++]!;
			const b2 = bytes[i++]!;
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null;
			out += String.fromCharCode(
				((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f),
			);
		} else if ((b0 & 0xf8) === 0xf0) {
			if (i + 2 >= length) return null;
			const b1 = bytes[i++]!;
			const b2 = bytes[i++]!;
			const b3 = bytes[i++]!;
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80)
				return null;
			const cp =
				(((b0 & 0x07) << 18) |
					((b1 & 0x3f) << 12) |
					((b2 & 0x3f) << 6) |
					(b3 & 0x3f)) -
				0x10000;
			if (cp < 0 || cp > 0xfffff) return null;
			out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
		} else {
			return null;
		}
	}
	return out;
}

function hash24(keyHash: number, bytes: Uint8Array, len: number): number {
	let h = keyHash;
	h ^= len & 0xff;
	h = Math.imul(h, 0x01000193);
	for (let i = 0; i < len; i++) {
		h ^= bytes[i]!;
		h = Math.imul(h, 0x01000193);
	}
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	return (h >>> 0) & 0xffffff;
}

function base32EncodeSlice(bytes: Uint8Array, len: number): string {
	let out = '';
	let bits = 0;
	let value = 0;
	for (let i = 0; i < len; i++) {
		value = (value << 8) | bytes[i]!;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			out += B32[(value >>> bits) & 31]!;
		}
	}
	if (bits > 0) out += B32[(value << (5 - bits)) & 31]!;
	return out;
}

function base32DecodeInto(
	text: string,
): { buf: Uint8Array; len: number } | null {
	const maxBytes = ((text.length * 5) >>> 3) + 1;
	scratchRaw = ensureScratch(scratchRaw, maxBytes);
	const out = scratchRaw;
	let len = 0;
	let bits = 0;
	let value = 0;
	for (let i = 2; i < text.length; i++) {
		const code = text.charCodeAt(i);
		let digit: number;
		if (code >= 97 && code <= 122) digit = code - 97;
		else if (code >= 50 && code <= 55) digit = code - 50 + 26;
		else return null;
		value = (value << 5) | digit;
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			out[len++] = (value >>> bits) & 0xff;
		}
	}
	return { buf: out, len };
}

/**
 * Deterministic, reversible, self-verifying token obfuscation.
 * Output is always lowercase `[a-z][a-z][a-z2-7]+` (a valid CSS identifier and
 * a valid lowercase HTML attribute suffix). Idempotent on already-obfuscated
 * tokens of the same key.
 */
export function obfuscateToken(value: string, key: string): string {
	if (!value) return value;
	const ks = keyState(key);
	const hit = ks.obfCache.get(value);
	if (hit !== undefined) return hit;
	if (
		value.length >= 7 &&
		value.charCodeAt(0) === ks.p0 &&
		value.charCodeAt(1) === ks.p1 &&
		deobfuscateToken(value, key) !== null
	) {
		evictOldest(ks.obfCache, CACHE_LIMIT);
		ks.obfCache.set(value, value);
		return value;
	}
	const { buf: plain, len: plainLen } = utf8EncodeInto(value);
	const tag = hash24(ks.keyHash, plain, plainLen);
	const totalLen = 3 + plainLen;
	scratchPayload = ensureScratch(scratchPayload, totalLen);
	const payload = scratchPayload;
	payload[0] = (tag >>> 16) & 0xff;
	payload[1] = (tag >>> 8) & 0xff;
	payload[2] = tag & 0xff;
	let state = tag ^ 0x9e3779b9;
	for (let i = 0; i < ks.bytes.length; i++) {
		state ^= ks.bytes[i]! << ((i & 3) * 8);
		state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d);
	}
	for (let i = 0; i < plainLen; i++) {
		state = (state + 0x9e3779b9) | 0;
		let z = state;
		z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
		z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
		z = (z ^ (z >>> 16)) >>> 0;
		payload[3 + i] = plain[i]! ^ (z & 0xff);
	}
	const result = ks.prefix + base32EncodeSlice(payload, totalLen);
	evictOldest(ks.obfCache, CACHE_LIMIT);
	ks.obfCache.set(value, result);
	ks.obfCache.set(result, result);
	evictOldest(ks.deobfCache, CACHE_LIMIT);
	ks.deobfCache.set(result, value);
	return result;
}

/**
 * Reverses `obfuscateToken` for `key`. Returns `null` if `token` was not
 * produced by `obfuscateToken` with `key`.
 */
export function deobfuscateToken(token: string, key: string): string | null {
	if (token.length < 7) return null;
	const ks = keyState(key);
	if (token.charCodeAt(0) !== ks.p0 || token.charCodeAt(1) !== ks.p1)
		return null;
	const hit = ks.deobfCache.get(token);
	if (hit !== undefined) return hit;
	const decoded = base32DecodeInto(token);
	if (!decoded || decoded.len < 3) return null;
	const raw = decoded.buf;
	const tag = (raw[0]! << 16) | (raw[1]! << 8) | raw[2]!;
	const cipherLen = decoded.len - 3;
	scratchPlain = ensureScratch(scratchPlain, cipherLen);
	const plain = scratchPlain;
	let state = tag ^ 0x9e3779b9;
	for (let i = 0; i < ks.bytes.length; i++) {
		state ^= ks.bytes[i]! << ((i & 3) * 8);
		state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d);
	}
	for (let i = 0; i < cipherLen; i++) {
		state = (state + 0x9e3779b9) | 0;
		let z = state;
		z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
		z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
		z = (z ^ (z >>> 16)) >>> 0;
		plain[i] = raw[3 + i]! ^ (z & 0xff);
	}
	const result =
		hash24(ks.keyHash, plain, cipherLen) === tag
			? utf8DecodeSlice(plain, cipherLen)
			: null;
	evictOldest(ks.deobfCache, CACHE_LIMIT);
	ks.deobfCache.set(token, result);
	return result;
}

export function obfuscateId(value: string, key: string): string {
	return value ? obfuscateToken(value, key) : value;
}

export function deobfuscateId(value: string, key: string): string {
	if (!value) return value;
	return deobfuscateToken(value, key) ?? value;
}

// HTML Living Standard 4.13.3: built-in hyphenated SVG/MathML tag names that
// are never valid custom element names.
function isReservedHyphenTag(tag: string): boolean {
	switch (tag) {
		case 'annotation-xml':
		case 'color-profile':
		case 'font-face':
		case 'font-face-src':
		case 'font-face-uri':
		case 'font-face-format':
		case 'font-face-name':
		case 'missing-glyph':
			return true;
		default:
			return false;
	}
}

function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** True when `name` is a valid HTML custom element tag name (contains `-`, starts with ASCII letter, not reserved). */
export function isCustomElementTag(name: string): boolean {
	const len = name.length;
	if (len < 2) return false;
	const c0 = name.charCodeAt(0);
	if (!isAsciiLetter(c0)) return false;
	let hasDash = false;
	let hasUpper = c0 >= 65 && c0 <= 90;
	for (let i = 1; i < len; i++) {
		const c = name.charCodeAt(i);
		if (c >= 97 && c <= 122) continue;
		if (c >= 65 && c <= 90) {
			hasUpper = true;
			continue;
		}
		if (c === 45) {
			hasDash = true;
			continue;
		}
		if ((c >= 48 && c <= 57) || c === 46 || c === 95 || c >= 0xb7) continue;
		return false;
	}
	if (!hasDash) return false;
	if (len >= 9 && len <= 16) {
		const lower = hasUpper ? name.toLowerCase() : name;
		if (isReservedHyphenTag(lower)) return false;
	}
	return true;
}

/**
 * Deterministic, reversible custom element tag name obfuscation.
 * Output is always `<p0><p1>-<base32>` (valid lowercase custom element name).
 * Idempotent on already-obfuscated tags of the same key.
 */
export function obfuscateTagName(tag: string, key: string): string {
	if (!tag || !tag.includes('-')) return tag;
	const ks = keyState(key);
	const hit = ks.tagObfCache.get(tag);
	if (hit !== undefined) return hit;
	if (!isCustomElementTag(tag)) {
		evictOldest(ks.tagObfCache, CACHE_LIMIT);
		ks.tagObfCache.set(tag, tag);
		return tag;
	}
	const lower = tag.toLowerCase();
	if (
		lower.length >= 8 &&
		lower.charCodeAt(0) === ks.p0 &&
		lower.charCodeAt(1) === ks.p1 &&
		lower.charCodeAt(2) === 45 &&
		deobfuscateToken(lower.slice(0, 2) + lower.slice(3), key) !== null
	) {
		evictOldest(ks.tagObfCache, CACHE_LIMIT);
		ks.tagObfCache.set(tag, lower);
		return lower;
	}
	const tok = obfuscateToken(lower, key);
	const out = `${tok.slice(0, 2)}-${tok.slice(2)}`;
	evictOldest(ks.tagObfCache, CACHE_LIMIT);
	ks.tagObfCache.set(tag, out);
	ks.tagObfCache.set(out, out);
	evictOldest(ks.tagDeobfCache, CACHE_LIMIT);
	ks.tagDeobfCache.set(out, lower);
	ks.tagDeobfCache.set(out.toUpperCase(), lower.toUpperCase());
	return out;
}

/**
 * Reverses `obfuscateTagName`. Preserves all-uppercase input (e.g. `element.tagName`
 * / `node.nodeName` in HTML documents).
 */
export function deobfuscateTagName(tag: string, key: string): string {
	if (!tag || tag.length < 8 || !tag.includes('-')) return tag;
	const ks = keyState(key);
	const hit = ks.tagDeobfCache.get(tag);
	if (hit !== undefined) return hit;
	const lower = tag.toLowerCase();
	let out = tag;
	if (
		lower.charCodeAt(0) === ks.p0 &&
		lower.charCodeAt(1) === ks.p1 &&
		lower.charCodeAt(2) === 45
	) {
		const decoded = deobfuscateToken(lower.slice(0, 2) + lower.slice(3), key);
		if (decoded !== null) {
			out = tag === tag.toUpperCase() ? decoded.toUpperCase() : decoded;
		}
	}
	evictOldest(ks.tagDeobfCache, CACHE_LIMIT);
	ks.tagDeobfCache.set(tag, out);
	return out;
}

function rawHtmlTagAt(html: string, start: number, len: number): string | null {
	switch (len) {
		case 3:
			if (
				(html.charCodeAt(start) | 32) === 120 &&
				(html.charCodeAt(start + 1) | 32) === 109 &&
				(html.charCodeAt(start + 2) | 32) === 112
			) {
				return 'xmp';
			}
			return null;
		case 5: {
			const c0 = html.charCodeAt(start) | 32;
			if (
				c0 === 115 &&
				(html.charCodeAt(start + 1) | 32) === 116 &&
				(html.charCodeAt(start + 2) | 32) === 121 &&
				(html.charCodeAt(start + 3) | 32) === 108 &&
				(html.charCodeAt(start + 4) | 32) === 101
			) {
				return 'style';
			}
			if (
				c0 === 116 &&
				(html.charCodeAt(start + 1) | 32) === 105 &&
				(html.charCodeAt(start + 2) | 32) === 116 &&
				(html.charCodeAt(start + 3) | 32) === 108 &&
				(html.charCodeAt(start + 4) | 32) === 101
			) {
				return 'title';
			}
			return null;
		}
		case 6:
			if (
				(html.charCodeAt(start) | 32) === 115 &&
				(html.charCodeAt(start + 1) | 32) === 99 &&
				(html.charCodeAt(start + 2) | 32) === 114 &&
				(html.charCodeAt(start + 3) | 32) === 105 &&
				(html.charCodeAt(start + 4) | 32) === 112 &&
				(html.charCodeAt(start + 5) | 32) === 116
			) {
				return 'script';
			}
			return null;
		case 8:
			if (
				(html.charCodeAt(start) | 32) === 116 &&
				(html.charCodeAt(start + 1) | 32) === 101 &&
				(html.charCodeAt(start + 2) | 32) === 120 &&
				(html.charCodeAt(start + 3) | 32) === 116 &&
				(html.charCodeAt(start + 4) | 32) === 97 &&
				(html.charCodeAt(start + 5) | 32) === 114 &&
				(html.charCodeAt(start + 6) | 32) === 101 &&
				(html.charCodeAt(start + 7) | 32) === 97
			) {
				return 'textarea';
			}
			return null;
		default:
			return null;
	}
}

function isTagNameChar(code: number): boolean {
	return (
		(code >= 97 && code <= 122) ||
		(code >= 65 && code <= 90) ||
		(code >= 48 && code <= 57) ||
		code === 45 ||
		code === 46 ||
		code === 95 ||
		code === 58
	);
}

function rewriteHTMLCustomTags(
	html: string,
	key: string,
	obfuscate: boolean,
	state?: { rawTag: string | null },
): string {
	if (!html || (!html.includes('<') && !state?.rawTag)) return html;
	if (!state?.rawTag && !html.includes('-')) return html;
	const mayHaveIs =
		html.includes('is=') ||
		html.includes('is ') ||
		html.includes('IS=') ||
		html.includes('IS ');
	let out = '';
	let last = 0;
	let i = 0;
	const n = html.length;
	let rawTag = state?.rawTag ?? null;

	while (i < n) {
		if (rawTag) {
			const tlen = rawTag.length;
			const nlen = tlen + 2;
			let found = -1;
			let pos = i;
			while (pos < n) {
				const idx = html.indexOf('</', pos);
				if (idx < 0) break;
				if (idx + nlen <= n) {
					let match = true;
					for (let k = 0; k < tlen; k++) {
						if ((html.charCodeAt(idx + 2 + k) | 32) !== rawTag.charCodeAt(k)) {
							match = false;
							break;
						}
					}
					if (match) {
						const after = idx + nlen;
						const ch = after < n ? html.charCodeAt(after) : 62;
						if (
							ch === 62 ||
							ch === 32 ||
							ch === 9 ||
							ch === 10 ||
							ch === 12 ||
							ch === 13 ||
							ch === 47
						) {
							found = idx;
							break;
						}
					}
				}
				pos = idx + 2;
			}
			if (found < 0) {
				break;
			}
			const closeGt = html.indexOf('>', found + nlen);
			rawTag = null;
			i = closeGt < 0 ? n : closeGt + 1;
			continue;
		}

		const lt = html.indexOf('<', i);
		if (lt < 0) break;
		if (lt + 1 >= n) break;

		// HTML comment <!-- ... --> (including abrupt <!-->, <!--->, and --!>)
		if (
			html.charCodeAt(lt + 1) === 33 &&
			html.charCodeAt(lt + 2) === 45 &&
			html.charCodeAt(lt + 3) === 45
		) {
			if (html.charCodeAt(lt + 4) === 62) {
				i = lt + 5;
				continue;
			}
			if (html.charCodeAt(lt + 4) === 45 && html.charCodeAt(lt + 5) === 62) {
				i = lt + 6;
				continue;
			}
			const end = html.indexOf('-->', lt + 4);
			const endBang = html.indexOf('--!>', lt + 4);
			if (endBang >= 0 && (end < 0 || endBang < end)) {
				i = endBang + 4;
			} else {
				i = end < 0 ? n : end + 3;
			}
			continue;
		}
		// Other <! ... > or <? ... >
		if (html.charCodeAt(lt + 1) === 33 || html.charCodeAt(lt + 1) === 63) {
			const end = html.indexOf('>', lt + 2);
			i = end < 0 ? n : end + 1;
			continue;
		}

		const isClose = html.charCodeAt(lt + 1) === 47;
		const nameStart = isClose ? lt + 2 : lt + 1;
		if (nameStart >= n || !isAsciiLetter(html.charCodeAt(nameStart))) {
			i = lt + 1;
			continue;
		}
		let nameEnd = nameStart + 1;
		let hasDash = false;
		while (nameEnd < n) {
			const c = html.charCodeAt(nameEnd);
			if (!isTagNameChar(c)) break;
			if (c === 45) hasDash = true;
			nameEnd++;
		}

		// Scan to the end of the tag, skipping quoted attribute values
		let j = nameEnd;
		while (j < n) {
			const c = html.charCodeAt(j);
			if (c === 34 || c === 39) {
				const q = c;
				j++;
				while (j < n && html.charCodeAt(j) !== q) j++;
				if (j < n) j++;
			} else if (c === 62) {
				break;
			} else {
				j++;
			}
		}
		const tagEnd = j < n ? j + 1 : n;

		if (hasDash) {
			const rawName = html.slice(nameStart, nameEnd);
			const nextName = obfuscate
				? obfuscateTagName(rawName, key)
				: deobfuscateTagName(rawName, key);
			if (nextName !== rawName) {
				out += html.slice(last, nameStart) + nextName;
				last = nameEnd;
			}
		} else if (!isClose) {
			// Self-closing <script/> in HTML still opens script, but only enter
			// rawTag if there is a closing '>'
			const matchedRaw = rawHtmlTagAt(html, nameStart, nameEnd - nameStart);
			if (matchedRaw && j < n) rawTag = matchedRaw;
		}

		// Also rewrite `is="custom-el"` attribute on opening built-in tags
		if (mayHaveIs && !isClose && nameEnd < j) {
			const attrs = html.slice(nameEnd, j);
			if (/\bis\s*=/i.test(attrs)) {
				const rewrittenAttrs = attrs.replace(
					/(\s+is\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
					(
						m,
						pre: string,
						dq: string | undefined,
						sq: string | undefined,
						uq: string | undefined,
					) => {
						const val = dq ?? sq ?? uq ?? '';
						if (!val.includes('-')) return m;
						const nextVal = obfuscate
							? obfuscateTagName(val, key)
							: deobfuscateTagName(val, key);
						if (nextVal === val) return m;
						const q = dq !== undefined ? '"' : sq !== undefined ? "'" : '';
						return `${pre}${q}${nextVal}${q}`;
					},
				);
				if (rewrittenAttrs !== attrs) {
					out += html.slice(last, nameEnd) + rewrittenAttrs;
					last = j;
				}
			}
		}

		i = tagEnd;
	}

	if (state) state.rawTag = rawTag;
	if (last === 0) return html;
	return out + html.slice(last);
}

/** Obfuscate custom element open/close tag names (and `is="..."`) in an HTML string or streaming chunk. */
export function obfuscateHTMLTags(
	html: string,
	key: string,
	state?: { rawTag: string | null },
): string {
	return rewriteHTMLCustomTags(html, key, true, state);
}

/** Reverse `obfuscateHTMLTags` for HTML readback (`innerHTML`, `outerHTML`, `getHTML`, `XMLSerializer`). */
export function deobfuscateHTMLTags(html: string, key: string): string {
	return rewriteHTMLCustomTags(html, key, false);
}

const NON_ASCII_RE = /[\u0080-\uffff]/;

function isAsciiWs(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
}

function mapClassTokens(
	value: string,
	key: string,
	obfuscate: boolean,
): string {
	const len = value.length;
	if (NON_ASCII_RE.test(value)) {
		return obfuscate
			? value.replace(/\S+/g, (token) => obfuscateToken(token, key))
			: value.replace(/\S+/g, (token) => deobfuscateToken(token, key) ?? token);
	}
	let out = '';
	let i = 0;
	while (i < len) {
		const wsStart = i;
		while (i < len && isAsciiWs(value.charCodeAt(i))) i++;
		if (i > wsStart) out += value.slice(wsStart, i);
		if (i >= len) break;
		const tokStart = i;
		while (i < len && !isAsciiWs(value.charCodeAt(i))) i++;
		const tok = value.slice(tokStart, i);
		out += obfuscate
			? obfuscateToken(tok, key)
			: (deobfuscateToken(tok, key) ?? tok);
	}
	return out;
}

export function obfuscateClassList(value: string, key: string): string {
	if (!value) return value;
	const ks = keyState(key);
	const hit = ks.clsObfCache.get(value);
	if (hit !== undefined) return hit;
	const out =
		value.indexOf(' ') < 0 &&
		value.indexOf('\t') < 0 &&
		value.indexOf('\n') < 0 &&
		value.indexOf('\r') < 0
			? obfuscateToken(value, key)
			: mapClassTokens(value, key, true);
	evictOldest(ks.clsObfCache, CACHE_LIMIT);
	ks.clsObfCache.set(value, out);
	ks.clsObfCache.set(out, out);
	evictOldest(ks.clsDeobfCache, CACHE_LIMIT);
	ks.clsDeobfCache.set(out, value);
	return out;
}

export function deobfuscateClassList(value: string, key: string): string {
	if (!value) return value;
	const ks = keyState(key);
	const hit = ks.clsDeobfCache.get(value);
	if (hit !== undefined) return hit;
	const out =
		value.indexOf(' ') < 0 &&
		value.indexOf('\t') < 0 &&
		value.indexOf('\n') < 0 &&
		value.indexOf('\r') < 0
			? (deobfuscateToken(value, key) ?? value)
			: mapClassTokens(value, key, false);
	evictOldest(ks.clsDeobfCache, CACHE_LIMIT);
	ks.clsDeobfCache.set(value, out);
	return out;
}

function isFrameworkAttr(lower: string): boolean {
	if (lower.length < 3) return false;
	switch (lower.charCodeAt(0)) {
		case 106: // j
			switch (lower) {
				case 'jsname':
				case 'jscontroller':
				case 'jsaction':
				case 'jsmodel':
				case 'jsdata':
				case 'jslog':
				case 'jsshadow':
				case 'jsslot':
				case 'jsowner':
					return true;
				default:
					return false;
			}
		case 121: // y
			return lower.startsWith('yt-') || lower.startsWith('ytd-');
		case 116: // t
			return (
				lower === 'testid' || lower === 'test-id' || lower.startsWith('tp-yt-')
			);
		case 110: // n
			return lower.startsWith('ng-');
		case 95: // _
			return lower.startsWith('_ngcontent-') || lower.startsWith('_nghost-');
		case 115: // s
			return lower.startsWith('svelte-');
		case 97: // a
			return (
				lower === 'ad-slot' ||
				lower === 'ad-unit' ||
				lower === 'ad-client' ||
				lower.startsWith('astro-')
			);
		case 113: // q
			return lower === 'qa-id';
		default:
			return false;
	}
}

export function isDataAttr(name: string, markerPrefix = ''): boolean {
	if (name.length <= 5) return false;
	if (
		(name.charCodeAt(0) | 32) !== 100 ||
		(name.charCodeAt(1) | 32) !== 97 ||
		(name.charCodeAt(2) | 32) !== 116 ||
		(name.charCodeAt(3) | 32) !== 97 ||
		name.charCodeAt(4) !== 45
	)
		return false;
	if (markerPrefix) {
		const mLen = markerPrefix.length;
		if (name.length >= mLen) {
			let match = true;
			for (let i = 0; i < mLen; i++) {
				const a = name.charCodeAt(i);
				const b = markerPrefix.charCodeAt(i);
				if (
					a !== b &&
					!(
						a >= 65 &&
						a <= 90 &&
						a + 32 === (b >= 65 && b <= 90 ? b + 32 : b)
					) &&
					!(b >= 65 && b <= 90 && b + 32 === (a >= 65 && a <= 90 ? a + 32 : a))
				) {
					match = false;
					break;
				}
			}
			if (match) return false;
		}
	}
	return true;
}

/** True when `name` is a `data-*` attribute or a known framework custom attribute to randomize. */
export function isObfuscatedAttrName(name: string, markerPrefix = ''): boolean {
	if (name.length < 3) return false;
	const raw0 = name.charCodeAt(0);
	if (raw0 === 95) return isFrameworkAttr(name.toLowerCase());
	switch (raw0 | 32) {
		case 100: // d
			return isDataAttr(name, markerPrefix);
		case 97: // a
		case 106: // j
		case 110: // n
		case 113: // q
		case 115: // s
		case 116: // t
		case 121: // y
			return isFrameworkAttr(name.toLowerCase());
		default:
			return false;
	}
}

export function obfuscateAttrName(
	name: string,
	key: string,
	markerPrefix = '',
): string {
	const ks = keyState(key, markerPrefix);
	const hit = ks.attrObfCache.get(name);
	if (hit !== undefined) return hit;
	const lower = name.toLowerCase();
	let out = name;
	const lc0 = lower.charCodeAt(0);
	if (lc0 === 100 && isDataAttr(lower, markerPrefix)) {
		out = `data-${obfuscateToken(lower.slice(5), key)}`;
	} else if (isFrameworkAttr(lower)) {
		if (
			lower.length >= 8 &&
			lower.charCodeAt(0) === ks.p0 &&
			lower.charCodeAt(1) === ks.p1 &&
			lower.charCodeAt(2) === 45 &&
			deobfuscateToken(lower.slice(0, 2) + lower.slice(3), key) !== null
		) {
			out = lower;
		} else {
			const tok = obfuscateToken(lower, key);
			out = `${tok.slice(0, 2)}-${tok.slice(2)}`;
		}
	}
	evictOldest(ks.attrObfCache, CACHE_LIMIT);
	ks.attrObfCache.set(name, out);
	if (out !== name) {
		ks.attrObfCache.set(out, out);
		evictOldest(ks.attrDeobfCache, CACHE_LIMIT);
		ks.attrDeobfCache.set(out, lower);
	}
	return out;
}

const ATTR_OP_VALUE_RE =
	/^(\s*)([~|^$*]?=)(\s*)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]"'=<>`]+))(.*)$/s;
const NTH_OF_RE = /^([\s\S]*?\bof\s+)([\s\S]+)$/i;

export function deobfuscateAttrName(name: string, key: string): string {
	if (name.length < 8 || name.indexOf('-') < 0) return name;
	const ks = keyState(key);
	const hit = ks.attrDeobfCache.get(name);
	if (hit !== undefined) return hit;
	const lower = name.toLowerCase();
	let out = name;
	if (
		lower.length > 5 &&
		lower.charCodeAt(0) === 100 &&
		lower.charCodeAt(1) === 97 &&
		lower.charCodeAt(2) === 116 &&
		lower.charCodeAt(3) === 97 &&
		lower.charCodeAt(4) === 45
	) {
		const decoded = deobfuscateToken(lower.slice(5), key);
		if (decoded !== null) out = `data-${decoded}`;
	} else if (
		lower.charCodeAt(2) === 45 &&
		lower.charCodeAt(0) === ks.p0 &&
		lower.charCodeAt(1) === ks.p1
	) {
		const decoded = deobfuscateToken(lower.slice(0, 2) + lower.slice(3), key);
		if (decoded !== null) out = decoded;
	}
	evictOldest(ks.attrDeobfCache, CACHE_LIMIT);
	ks.attrDeobfCache.set(name, out);
	return out;
}

export function obfuscateExportParts(value: string, key: string): string {
	if (!value) return value;
	if (value.indexOf(',') === -1) {
		const colon = value.indexOf(':');
		if (colon < 0) return obfuscateClassList(value, key);
		return `${obfuscateClassList(value.slice(0, colon), key)}:${obfuscateClassList(value.slice(colon + 1), key)}`;
	}
	const parts = value.split(',');
	let out = '';
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		const colon = entry.indexOf(':');
		const part =
			colon < 0
				? obfuscateClassList(entry, key)
				: `${obfuscateClassList(entry.slice(0, colon), key)}:${obfuscateClassList(entry.slice(colon + 1), key)}`;
		out = i === 0 ? part : `${out},${part}`;
	}
	return out;
}

export function deobfuscateExportParts(value: string, key: string): string {
	if (!value) return value;
	if (value.indexOf(',') === -1) {
		const colon = value.indexOf(':');
		if (colon < 0) return deobfuscateClassList(value, key);
		return `${deobfuscateClassList(value.slice(0, colon), key)}:${deobfuscateClassList(value.slice(colon + 1), key)}`;
	}
	const parts = value.split(',');
	let out = '';
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		const colon = entry.indexOf(':');
		const part =
			colon < 0
				? deobfuscateClassList(entry, key)
				: `${deobfuscateClassList(entry.slice(0, colon), key)}:${deobfuscateClassList(entry.slice(colon + 1), key)}`;
		out = i === 0 ? part : `${out},${part}`;
	}
	return out;
}

function readCssHexEscape(s: string, pos: number): [number, number] | null {
	const len = s.length;
	let i = pos;
	let cp = 0;
	let digits = 0;
	while (i < len && digits < 6) {
		const c = s.charCodeAt(i);
		let d: number;
		if (c >= 48 && c <= 57) d = c - 48;
		else if (c >= 97 && c <= 102) d = c - 87;
		else if (c >= 65 && c <= 70) d = c - 55;
		else break;
		cp = (cp << 4) | d;
		digits++;
		i++;
	}
	if (digits === 0) return null;
	if (i < len) {
		const ws = s.charCodeAt(i);
		if (ws === 13) {
			i += i + 1 < len && s.charCodeAt(i + 1) === 10 ? 2 : 1;
		} else if (ws === 32 || ws === 9 || ws === 10 || ws === 12) {
			i++;
		}
	}
	return [cp, i];
}

/** Unescape a CSS identifier token into its raw string value. */
function unescapeCSSIdent(raw: string): string {
	let bs = raw.indexOf('\\');
	if (bs === -1) return raw;
	let out = '';
	let start = 0;
	while (bs !== -1) {
		if (bs > start) out += raw.slice(start, bs);
		if (bs + 1 >= raw.length) {
			out += '\\';
			start = raw.length;
			break;
		}
		const hex = readCssHexEscape(raw, bs + 1);
		if (hex) {
			const cp = hex[0];
			out +=
				cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
					? String.fromCodePoint(cp)
					: String.fromCharCode(0xfffd);
			start = hex[1];
		} else {
			out += raw[bs + 1]!;
			start = bs + 2;
		}
		bs = raw.indexOf('\\', start);
	}
	if (start < raw.length) out += raw.slice(start);
	return out;
}

/** Unescape a quoted CSS string (without surrounding quotes). */
function unescapeCSSString(raw: string): string {
	let bs = raw.indexOf('\\');
	if (bs === -1) return raw;
	let out = '';
	let start = 0;
	while (bs !== -1) {
		if (bs > start) out += raw.slice(start, bs);
		if (bs + 1 >= raw.length) {
			out += '\\';
			start = raw.length;
			break;
		}
		const next = raw[bs + 1];
		if (next === '\n' || next === '\f') {
			start = bs + 2;
			bs = raw.indexOf('\\', start);
			continue;
		}
		if (next === '\r') {
			start = bs + (raw[bs + 2] === '\n' ? 3 : 2);
			bs = raw.indexOf('\\', start);
			continue;
		}
		const hex = readCssHexEscape(raw, bs + 1);
		if (hex) {
			const cp = hex[0];
			out +=
				cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)
					? String.fromCodePoint(cp)
					: String.fromCharCode(0xfffd);
			start = hex[1];
		} else {
			out += next!;
			start = bs + 2;
		}
		bs = raw.indexOf('\\', start);
	}
	if (start < raw.length) out += raw.slice(start);
	return out;
}

function isIdentChar(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 45 || // -
		code === 95 || // _
		code >= 128
	);
}

/** Read a CSS identifier starting at `start`; returns the end index. */
function readCSSIdent(input: string, start: number): number {
	let i = start;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === '\\' && i + 1 < input.length) {
			const hex = readCssHexEscape(input, i + 1);
			i = hex ? hex[1] : i + 2;
		} else if (isIdentChar(input.charCodeAt(i))) {
			i++;
		} else {
			break;
		}
	}
	return i;
}

/** Read a CSS string starting at its opening quote `start`; returns index after closing quote. */
function readCSSString(input: string, start: number): number {
	const quote = input[start]!;
	let i = start + 1;
	while (i < input.length) {
		const ch = input[i]!;
		if (ch === '\\') i += 2;
		else if (ch === quote) return i + 1;
		else i++;
	}
	return i;
}

/** Read a CSS comment starting at `/*`; returns index after `*\/`. */
function readCSSComment(input: string, start: number): number {
	const end = input.indexOf('*/', start + 2);
	return end < 0 ? input.length : end + 2;
}

function isSelectorPseudo(name: string): boolean {
	switch (name) {
		case 'is':
		case 'where':
		case 'not':
		case 'has':
		case 'matches':
		case '-webkit-any':
		case '-moz-any':
		case 'host':
		case 'host-context':
		case 'slotted':
			return true;
		default:
			return false;
	}
}

function transformAttrSelector(
	content: string,
	key: string,
	obfuscate: boolean,
	markerPrefix: string,
): string {
	// [ attr ] or [ attr op val flags ]
	let i = 0;
	while (i < content.length && isSpaceCode(content.charCodeAt(i))) i++;
	// optional namespace prefix `ns|` or `*|`
	if (content[i] === '*' && content[i + 1] === '|') {
		i += 2;
	} else {
		const firstEnd = readCSSIdent(content, i);
		if (content[firstEnd] === '|' && content[firstEnd + 1] !== '=') {
			i = firstEnd + 1;
		}
	}
	const localStart = i;
	const localEnd = readCSSIdent(content, localStart);
	if (localEnd === localStart) return content;
	const rawName = content.slice(localStart, localEnd);
	const attrName = unescapeCSSIdent(rawName).toLowerCase();
	const prefixPart = content.slice(0, localStart);
	let rest = content.slice(localEnd);

	let newName = rawName;
	if (obfuscate && isObfuscatedAttrName(attrName, markerPrefix)) {
		newName = obfuscateAttrName(attrName, key, markerPrefix);
	} else if (!obfuscate) {
		newName = deobfuscateAttrName(attrName, key);
	}

	if (
		attrName === 'id' ||
		attrName === 'name' ||
		attrName === 'class' ||
		attrName === 'slot' ||
		attrName === 'part'
	) {
		const match = ATTR_OP_VALUE_RE.exec(rest);
		if (match) {
			const [, ws1, op, ws2, dq, sq, bare, tail] = match;
			const val =
				dq !== undefined
					? unescapeCSSString(dq)
					: sq !== undefined
						? unescapeCSSString(sq)
						: unescapeCSSIdent(bare!);
			let nextVal: string | null = null;
			if (attrName === 'id' || attrName === 'slot') {
				if (op === '=') {
					nextVal = obfuscate ? obfuscateId(val, key) : deobfuscateId(val, key);
				}
			} else if (attrName === 'name') {
				if (op === '=') {
					if (obfuscate) {
						const obf = obfuscateId(val, key);
						if (obf !== val) {
							const q =
								sq !== undefined && dq === undefined
									? formatCssQuoted(obf, "'")
									: formatCssQuoted(obf, '"');
							return `:is([${prefixPart}${newName}${ws1}=${ws2}${q}${tail}],[${content}])`;
						}
					} else {
						nextVal = deobfuscateId(val, key);
					}
				}
			} else if (attrName === 'class' || attrName === 'part') {
				if (op === '=') {
					nextVal = obfuscate
						? obfuscateClassList(val, key)
						: deobfuscateClassList(val, key);
				} else if (op === '~=') {
					nextVal = obfuscate ? obfuscateId(val, key) : deobfuscateId(val, key);
				}
			}
			if (nextVal !== null) {
				const quoted =
					sq !== undefined && dq === undefined
						? formatCssQuoted(nextVal, "'")
						: formatCssQuoted(nextVal, '"');
				rest = `${ws1}${op}${ws2}${quoted}${tail}`;
			}
		}
	}

	return `${prefixPart}${newName}${rest}`;
}

function transformSelector(
	selector: string,
	key: string,
	obfuscate: boolean,
	markerPrefix: string,
): string {
	let out = '';
	let last = 0;
	let i = 0;
	const n = selector.length;
	while (i < n) {
		const code = selector.charCodeAt(i);
		if (code === 47 && selector.charCodeAt(i + 1) === 42) {
			i = readCSSComment(selector, i);
			continue;
		}
		if (code === 34 || code === 39) {
			i = readCSSString(selector, i);
			continue;
		}
		if (code === 91) {
			let j = i + 1;
			while (j < n && selector.charCodeAt(j) !== 93) {
				const c = selector.charCodeAt(j);
				if (c === 34 || c === 39) j = readCSSString(selector, j);
				else if (c === 92) j += 2;
				else j++;
			}
			const inner = selector.slice(i + 1, j);
			const transformed = transformAttrSelector(
				inner,
				key,
				obfuscate,
				markerPrefix,
			);
			const end = j < n ? j + 1 : j;
			if (transformed !== inner) {
				out +=
					selector.slice(last, i) +
					(transformed.startsWith(':is(')
						? transformed
						: `[${transformed}${j < n ? ']' : ''}`);
				last = end;
			}
			i = end;
			continue;
		}
		if (code === 35 || code === 46) {
			const end = readCSSIdent(selector, i + 1);
			if (end > i + 1) {
				const raw = selector.slice(i + 1, end);
				const ident = unescapeCSSIdent(raw);
				const next = obfuscate
					? obfuscateToken(ident, key)
					: (deobfuscateToken(ident, key) ?? raw);
				if (next !== raw) {
					out += selector.slice(last, i + 1) + next;
					last = end;
				}
				i = end;
				continue;
			}
		}
		if (code === 58) {
			// :pseudo(...): recurse into selector-taking functional pseudos
			let j = i + 1;
			if (selector.charCodeAt(j) === 58) j++;
			const nameEnd = readCSSIdent(selector, j);
			if (selector.charCodeAt(nameEnd) === 40) {
				let depth = 1;
				let k = nameEnd + 1;
				while (k < n && depth > 0) {
					const c = selector.charCodeAt(k);
					if (c === 34 || c === 39) k = readCSSString(selector, k);
					else if (c === 47 && selector.charCodeAt(k + 1) === 42)
						k = readCSSComment(selector, k);
					else if (c === 92) k += 2;
					else if (c === 40) {
						depth++;
						k++;
					} else if (c === 41) {
						depth--;
						k++;
					} else k++;
				}
				const nlen = nameEnd - j;
				const p0 = nlen >= 2 ? selector.charCodeAt(j) | 32 : 0;
				if (
					p0 === 105 ||
					p0 === 119 ||
					p0 === 110 ||
					p0 === 104 ||
					p0 === 109 ||
					p0 === 45 ||
					p0 === 115 ||
					p0 === 112
				) {
					const pseudoName = selector.slice(j, nameEnd).toLowerCase();
					const argEnd = depth === 0 ? k - 1 : k;
					const inner = selector.slice(nameEnd + 1, argEnd);
					let nextInner = inner;
					if (isSelectorPseudo(pseudoName)) {
						nextInner = transformSelector(inner, key, obfuscate, markerPrefix);
					} else if (pseudoName === 'part') {
						nextInner = obfuscate
							? obfuscateClassList(inner, key)
							: deobfuscateClassList(inner, key);
					} else if (pseudoName.startsWith('nth-')) {
						const ofMatch = NTH_OF_RE.exec(inner);
						if (ofMatch) {
							nextInner =
								ofMatch[1]! +
								transformSelector(ofMatch[2]!, key, obfuscate, markerPrefix);
						}
					}
					if (nextInner !== inner) {
						out +=
							selector.slice(last, nameEnd + 1) +
							nextInner +
							(depth === 0 ? ')' : '');
						last = k;
					}
				}
				i = k;
				continue;
			}
			i = nameEnd;
			continue;
		}
		if (isAsciiLetter(code)) {
			const end = readCSSIdent(selector, i);
			// Namespace prefix `ns|tag`: emit `ns|` untouched and let the tag follow
			if (
				selector.charCodeAt(end) === 124 &&
				selector.charCodeAt(end + 1) !== 61
			) {
				i = end + 1;
				continue;
			}
			const raw = selector.slice(i, end);
			if (raw.includes('-')) {
				const ident = unescapeCSSIdent(raw);
				const next = obfuscate
					? obfuscateTagName(ident, key)
					: deobfuscateTagName(ident, key);
				if (next !== raw) {
					out += selector.slice(last, i) + next;
					last = end;
				}
			}
			i = end;
			continue;
		}
		i++;
	}
	if (last === 0) return selector;
	return out + selector.slice(last);
}

/** Rewrite `#id`, `.class`, `[id=...]`, `[name=...]`, `[class=...]`, and `[data-...]` in a CSS selector list. */
export function obfuscateSelector(
	selector: string,
	key: string,
	markerPrefix = '',
): string {
	const ks = keyState(key, markerPrefix);
	const hit = ks.selCache.get(selector);
	if (hit !== undefined) return hit;
	const result = transformSelector(selector, key, true, markerPrefix);
	evictOldest(ks.selCache, SEL_CACHE_LIMIT);
	ks.selCache.set(selector, result);
	return result;
}

/** Reverse `obfuscateSelector` back to original selectors. */
export function deobfuscateSelector(selector: string, key: string): string {
	const ks = keyState(key, '');
	const hit = ks.deobfSelCache.get(selector);
	if (hit !== undefined) return hit;
	const result = transformSelector(selector, key, false, '');
	evictOldest(ks.deobfSelCache, SEL_CACHE_LIMIT);
	ks.deobfSelCache.set(selector, result);
	return result;
}

function isNestedAtRule(name: string): boolean {
	switch (name) {
		case 'media':
		case 'supports':
		case 'document':
		case '-moz-document':
		case 'layer':
		case 'container':
		case 'scope':
		case 'starting-style':
			return true;
		default:
			return false;
	}
}

/** Find matching closing brace `}` for the `{` at `openIdx`; returns index after `}`. */
function findBlockEnd(css: string, openIdx: number): number {
	const len = css.length;
	let depth = 1;
	let i = openIdx + 1;
	while (i < len && depth > 0) {
		const c = css.charCodeAt(i);
		if (c === 125) {
			depth--;
			i++;
		} else if (c === 123) {
			depth++;
			i++;
		} else if (c === 34 || c === 39) {
			i = readCSSString(css, i);
		} else if (c === 47 && css.charCodeAt(i + 1) === 42) {
			i = readCSSComment(css, i);
		} else if (c === 92) {
			i += 2;
		} else {
			i++;
		}
	}
	return i;
}

function isSpaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function transformCSS(
	css: string,
	key: string,
	encode: boolean,
	markerPrefix: string,
): string {
	if (!css) return css;
	let out = '';
	let i = 0;
	const len = css.length;
	while (i < len) {
		const code = css.charCodeAt(i);
		if (isSpaceCode(code)) {
			const start = i++;
			while (i < len && isSpaceCode(css.charCodeAt(i))) i++;
			out += css.slice(start, i);
			continue;
		}
		if (code === 47 && css.charCodeAt(i + 1) === 42) {
			const end = readCSSComment(css, i);
			out += css.slice(i, end);
			i = end;
			continue;
		}
		if (code === 64) {
			const nameEnd = readCSSIdent(css, i + 1);
			// scan prelude until `{` or `;`
			let j = nameEnd;
			while (j < len) {
				const c = css.charCodeAt(j);
				if (c === 123 || c === 59) break;
				if (c === 34 || c === 39) j = readCSSString(css, j);
				else if (c === 47 && css.charCodeAt(j + 1) === 42)
					j = readCSSComment(css, j);
				else if (c === 92) j += 2;
				else j++;
			}
			if (j >= len || css.charCodeAt(j) === 59) {
				const end = j < len ? j + 1 : j;
				out += css.slice(i, end);
				i = end;
				continue;
			}
			const blockEnd = findBlockEnd(css, j);
			const nlen = nameEnd - (i + 1);
			if (
				nlen === 5 ||
				nlen === 7 ||
				nlen === 8 ||
				nlen === 9 ||
				nlen === 13 ||
				nlen === 14
			) {
				const atName = css.slice(i + 1, nameEnd).toLowerCase();
				if (isNestedAtRule(atName)) {
					const prelude = css.slice(i, j);
					const hasClose = css.charCodeAt(blockEnd - 1) === 125;
					const body = css.slice(j + 1, blockEnd - (hasClose ? 1 : 0));
					const transformedPrelude =
						atName === 'scope'
							? prelude.replace(
									/\(([^)]*)\)/g,
									(_, inner) =>
										`(${transformSelector(inner, key, encode, markerPrefix)})`,
								)
							: prelude;
					out +=
						transformedPrelude +
						'{' +
						transformCSS(body, key, encode, markerPrefix) +
						(hasClose ? '}' : '');
					i = blockEnd;
					continue;
				}
			}
			out += css.slice(i, blockEnd);
			i = blockEnd;
			continue;
		}
		// Style rule: prelude up to `{` is a selector list
		let j = i;
		while (j < len) {
			const c = css.charCodeAt(j);
			if (c === 123 || c === 125 || c === 59) break;
			if (c === 34 || c === 39) j = readCSSString(css, j);
			else if (c === 47 && css.charCodeAt(j + 1) === 42)
				j = readCSSComment(css, j);
			else if (c === 92) j += 2;
			else j++;
		}
		if (j >= len) {
			out += css.slice(i);
			break;
		}
		if (css.charCodeAt(j) !== 123) {
			out += css.slice(i, j + 1);
			i = j + 1;
			continue;
		}
		const selectorText = css.slice(i, j);
		const blockEnd = findBlockEnd(css, j);
		// Call transformSelector directly so one-shot stylesheet rules do not
		// thrash selCache used by JS querySelector/matches calls.
		out += transformSelector(selectorText, key, encode, markerPrefix);
		// Fast-path: 99% of CSS rules have no nested `{` inside their block.
		// When native CSS Nesting is present (`.card { &.active { ... } }`),
		// recurse into the block to transform nested selectors and at-rules.
		const innerClose =
			css.charCodeAt(blockEnd - 1) === 125 ? blockEnd - 1 : blockEnd;
		const nestedBrace = css.indexOf('{', j + 1);
		if (nestedBrace !== -1 && nestedBrace < innerClose) {
			out +=
				'{' +
				transformCSS(css.slice(j + 1, innerClose), key, encode, markerPrefix) +
				(innerClose < blockEnd ? '}' : '');
		} else {
			let block = css.slice(j, blockEnd);
			if (block.includes('url(') || block.includes('URL(')) {
				block = block.replace(
					/url\(\s*(["']?)#([^)"'\s]+)\1\s*\)/gi,
					(_m, q: string, id: string) =>
						`url(${q}#${encode ? obfuscateId(id, key) : deobfuscateId(id, key)}${q})`,
				);
			}
			if (block.includes('attr(') || block.includes('ATTR(')) {
				block = block.replace(
					/attr\(\s*(data-[a-z0-9_-]+)/gi,
					(_m, attr: string) =>
						`attr(${encode ? obfuscateAttrName(attr, key, markerPrefix) : deobfuscateAttrName(attr, key)}`,
				);
			}
			out += block;
		}
		i = blockEnd;
	}
	return out;
}

/**
 * Rewrite selectors across a full CSS stylesheet (or rule), leaving
 * declaration values, hex colors, strings, comments, `@keyframes`, and
 * `@font-face` untouched while recursing into `@media`/`@supports`/`@layer`/
 * `@container`/`@scope` and native CSS Nesting blocks.
 */
export function obfuscateCSS(
	css: string,
	key: string,
	markerPrefix = '',
): string {
	return transformCSS(css, key, true, markerPrefix);
}

/** Reverse `obfuscateCSS` back to original selectors for CSSOM / `<style>` readback. */
export function deobfuscateCSS(css: string, key: string): string {
	return transformCSS(css, key, false, '');
}

export interface DynamicAttrFilter {
	attr: 'id' | 'name' | 'class';
	op: '^=' | '$=' | '*=' | '|=';
	value: string;
	caseInsensitive: boolean;
}

/**
 * For JS DOM queries (`querySelector`, `querySelectorAll`, `matches`,
 * `closest`): if a selector contains prefix/suffix/substring attribute
 * matchers on `id`, `name`, or `class` (e.g. `div[id^="div-gpt-"]`), relax
 * them to `[id]`/`[name]`/`[class]` and return the filters to verify against
 * decoded values.
 */
export function prepareDynamicSelector(
	selector: string,
	key: string,
	markerPrefix = '',
): { selector: string; filters: DynamicAttrFilter[] } {
	const ks = keyState(key, markerPrefix);
	const hit = ks.dynSelCache.get(selector);
	if (hit !== undefined) return hit;
	const rewritten = obfuscateSelector(selector, key, markerPrefix);
	let result: { selector: string; filters: DynamicAttrFilter[] };
	if (!rewritten.includes('[') || !rewritten.includes('=')) {
		result = { selector: rewritten, filters: EMPTY_FILTERS };
	} else {
		const filters: DynamicAttrFilter[] = [];
		const relaxed = rewritten.replace(
			/\[\s*(id|name|class)\s*(\^=|\$=|\*=|\|=)\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]"'=<>`]+))(?:\s+([is]))?\s*\]/gi,
			(_full, attrRaw, op, dq, sq, bare, flag) => {
				const attr = String(attrRaw).toLowerCase() as 'id' | 'name' | 'class';
				const value =
					dq !== undefined
						? unescapeCSSString(dq)
						: sq !== undefined
							? unescapeCSSString(sq)
							: unescapeCSSIdent(bare!);
				filters.push({
					attr,
					op: op as '^=' | '$=' | '*=' | '|=',
					value,
					caseInsensitive: flag === 'i' || flag === 'I',
				});
				return `[${attr}]`;
			},
		);
		result = {
			selector: relaxed,
			filters: filters.length ? filters : EMPTY_FILTERS,
		};
	}
	evictOldest(ks.dynSelCache, SEL_CACHE_LIMIT);
	ks.dynSelCache.set(selector, result);
	return result;
}

export function matchDynamicFilter(
	actual: string | null,
	filter: DynamicAttrFilter,
): boolean {
	if (actual === null) return false;
	const a = filter.caseInsensitive ? actual.toLowerCase() : actual;
	const v = filter.caseInsensitive ? filter.value.toLowerCase() : filter.value;
	if (!v && (filter.op === '^=' || filter.op === '$=' || filter.op === '*='))
		return false;
	if (filter.op === '^=') return a.startsWith(v);
	if (filter.op === '$=') return a.endsWith(v);
	if (filter.op === '*=') return a.includes(v);
	return a === v || a.startsWith(`${v}-`);
}
