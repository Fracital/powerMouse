// Per-session deterministic, reversible DOM identifier and CSS selector
// obfuscation (ControllerInit.obfuscateDom). Shared by the service worker
// (external stylesheets) and the deferred document part (DOM hooks, <style>,
// CSSOM, queries, and built-in adblock cosmetic rules).
//
// Top-level code reads no browser globals (build.js DEFERRED_FILES rule).

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const CACHE_LIMIT = 4096;
const SEL_CACHE_LIMIT = 1024;
const KEY_CACHE_LIMIT = 8;

interface KeyState {
	bytes: number[];
	keyHash: number;
	prefix: string;
	p0: number;
	p1: number;
	obfCache: Map<string, string>;
	deobfCache: Map<string, string | null>;
	selCache: Map<string, string>;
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

function keyState(key: string): KeyState {
	if (lastState && lastKey === key) return lastState;
	if (!keyStates) keyStates = new Map();
	const existing = keyStates.get(key);
	if (existing) {
		lastKey = key;
		lastState = existing;
		return existing;
	}
	const out: number[] = [];
	for (let i = 0; i + 1 < key.length; i += 2) {
		const byte = parseInt(key.slice(i, i + 2), 16);
		out.push(Number.isNaN(byte) ? key.charCodeAt(i) & 0xff : byte);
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
		selCache: new Map(),
		dynSelCache: new Map(),
	};
	if (keyStates.size >= KEY_CACHE_LIMIT) {
		const oldest = keyStates.keys().next().value;
		if (oldest !== undefined) keyStates.delete(oldest);
	}
	keyStates.set(key, state);
	lastKey = key;
	lastState = state;
	return state;
}

function utf8EncodeInto(text: string): { buf: Uint8Array; len: number } {
	const n = text.length;
	scratchPlain = ensureScratch(scratchPlain, n * 3);
	const buf = scratchPlain;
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

export function obfuscateClassList(value: string, key: string): string {
	if (!value) return value;
	if (!/\s/.test(value)) return obfuscateToken(value, key);
	return value.replace(/\S+/g, (token) => obfuscateToken(token, key));
}

export function deobfuscateClassList(value: string, key: string): string {
	if (!value) return value;
	if (!/\s/.test(value)) return deobfuscateToken(value, key) ?? value;
	return value.replace(
		/\S+/g,
		(token) => deobfuscateToken(token, key) ?? token,
	);
}

export function isDataAttr(name: string, markerPrefix = ''): boolean {
	const lower = name.toLowerCase();
	if (!lower.startsWith('data-') || lower.length <= 5) return false;
	if (markerPrefix && lower.startsWith(markerPrefix.toLowerCase()))
		return false;
	return true;
}

export function obfuscateAttrName(
	name: string,
	key: string,
	markerPrefix = '',
): string {
	if (!isDataAttr(name, markerPrefix)) return name;
	const lower = name.toLowerCase();
	return `data-${obfuscateToken(lower.slice(5), key)}`;
}

export function deobfuscateAttrName(name: string, key: string): string {
	const lower = name.toLowerCase();
	if (!lower.startsWith('data-') || lower.length <= 5) return name;
	const decoded = deobfuscateToken(lower.slice(5), key);
	return decoded !== null ? `data-${decoded}` : name;
}

/** Unescape a CSS identifier token into its raw string value. */
function unescapeCSSIdent(raw: string): string {
	if (!raw.includes('\\')) return raw;
	let out = '';
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '\\' && i + 1 < raw.length) {
			const hex = /^[0-9a-fA-F]{1,6}[ \t\r\n\f]?/.exec(raw.slice(i + 1));
			if (hex) {
				const cp = parseInt(hex[0], 16);
				out +=
					cp > 0 && cp <= 0x10ffff
						? String.fromCodePoint(cp)
						: String.fromCharCode(0xfffd);
				i += hex[0].length;
			} else {
				out += raw[++i]!;
			}
		} else {
			out += raw[i]!;
		}
	}
	return out;
}

/** Unescape a quoted CSS string (without surrounding quotes). */
function unescapeCSSString(raw: string): string {
	if (!raw.includes('\\')) return raw;
	let out = '';
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '\\' && i + 1 < raw.length) {
			if (raw[i + 1] === '\n') {
				i++;
				continue;
			}
			const hex = /^[0-9a-fA-F]{1,6}[ \t\r\n\f]?/.exec(raw.slice(i + 1));
			if (hex) {
				const cp = parseInt(hex[0], 16);
				out +=
					cp > 0 && cp <= 0x10ffff
						? String.fromCodePoint(cp)
						: String.fromCharCode(0xfffd);
				i += hex[0].length;
			} else {
				out += raw[++i]!;
			}
		} else {
			out += raw[i]!;
		}
	}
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
			const hex = /^[0-9a-fA-F]{1,6}[ \t\r\n\f]?/.exec(input.slice(i + 1));
			i += hex ? 1 + hex[0].length : 2;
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

const SELECTOR_PSEUDOS = new Set([
	'is',
	'where',
	'not',
	'has',
	'matches',
	'-webkit-any',
	'-moz-any',
	'host',
	'host-context',
	'slotted',
]);

function transformAttrSelector(
	content: string,
	key: string,
	obfuscate: boolean,
	markerPrefix: string,
): string {
	// [ attr ] or [ attr op val flags ]
	let i = 0;
	while (i < content.length && /\s/.test(content[i]!)) i++;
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
	if (obfuscate && isDataAttr(attrName, markerPrefix)) {
		newName = obfuscateAttrName(attrName, key, markerPrefix);
	} else if (!obfuscate && attrName.startsWith('data-')) {
		newName = deobfuscateAttrName(attrName, key);
	}

	if (attrName === 'id' || attrName === 'name' || attrName === 'class') {
		const match =
			/^(\s*)([~|^$*]?=)(\s*)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s\]"'=<>`]+))(.*)$/s.exec(
				rest,
			);
		if (match) {
			const [, ws1, op, ws2, dq, sq, bare, tail] = match;
			const val =
				dq !== undefined
					? unescapeCSSString(dq)
					: sq !== undefined
						? unescapeCSSString(sq)
						: unescapeCSSIdent(bare!);
			let nextVal: string | null = null;
			if (attrName === 'id') {
				if (op === '=') {
					nextVal = obfuscate ? obfuscateId(val, key) : deobfuscateId(val, key);
				}
			} else if (attrName === 'name') {
				if (op === '=') {
					if (obfuscate) {
						const obf = obfuscateId(val, key);
						if (obf !== val) {
							const q =
								dq !== undefined
									? `"${obf.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
									: sq !== undefined
										? `'${obf.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
										: `"${obf.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
							return `:is([${prefixPart}${newName}${ws1}=${ws2}${q}${tail}],[${content}])`;
						}
					} else {
						nextVal = deobfuscateId(val, key);
					}
				}
			} else if (attrName === 'class') {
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
					dq !== undefined
						? `"${nextVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
						: sq !== undefined
							? `'${nextVal.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
							: `"${nextVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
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
	let i = 0;
	while (i < selector.length) {
		const ch = selector[i]!;
		if (ch === '/' && selector[i + 1] === '*') {
			const end = readCSSComment(selector, i);
			out += selector.slice(i, end);
			i = end;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const end = readCSSString(selector, i);
			out += selector.slice(i, end);
			i = end;
			continue;
		}
		if (ch === '[') {
			let j = i + 1;
			while (j < selector.length && selector[j] !== ']') {
				if (selector[j] === '"' || selector[j] === "'")
					j = readCSSString(selector, j);
				else if (selector[j] === '\\') j += 2;
				else j++;
			}
			const inner = selector.slice(i + 1, j);
			const transformed = transformAttrSelector(
				inner,
				key,
				obfuscate,
				markerPrefix,
			);
			out += transformed.startsWith(':is(')
				? transformed
				: `[${transformed}${j < selector.length ? ']' : ''}`;
			i = j < selector.length ? j + 1 : j;
			continue;
		}
		if (ch === '#' || ch === '.') {
			const end = readCSSIdent(selector, i + 1);
			if (end > i + 1) {
				const raw = selector.slice(i + 1, end);
				const ident = unescapeCSSIdent(raw);
				const next = obfuscate
					? obfuscateToken(ident, key)
					: (deobfuscateToken(ident, key) ?? raw);
				out += ch + next;
				i = end;
				continue;
			}
		}
		if (ch === ':') {
			// :pseudo(...): recurse into selector-taking functional pseudos
			let j = i + 1;
			if (selector[j] === ':') j++;
			const nameEnd = readCSSIdent(selector, j);
			const pseudoName = selector.slice(j, nameEnd).toLowerCase();
			if (selector[nameEnd] === '(') {
				// find matching ')'
				let depth = 1;
				let k = nameEnd + 1;
				while (k < selector.length && depth > 0) {
					const c = selector[k]!;
					if (c === '"' || c === "'") k = readCSSString(selector, k);
					else if (c === '/' && selector[k + 1] === '*')
						k = readCSSComment(selector, k);
					else if (c === '\\') k += 2;
					else if (c === '(') {
						depth++;
						k++;
					} else if (c === ')') {
						depth--;
						k++;
					} else k++;
				}
				const argEnd = depth === 0 ? k - 1 : k;
				const inner = selector.slice(nameEnd + 1, argEnd);
				const head = selector.slice(i, nameEnd + 1);
				if (SELECTOR_PSEUDOS.has(pseudoName)) {
					out +=
						head +
						transformSelector(inner, key, obfuscate, markerPrefix) +
						(depth === 0 ? ')' : '');
				} else if (pseudoName.startsWith('nth-')) {
					const ofMatch = /^([\s\S]*?\bof\s+)([\s\S]+)$/i.exec(inner);
					if (ofMatch) {
						out +=
							head +
							ofMatch[1]! +
							transformSelector(ofMatch[2]!, key, obfuscate, markerPrefix) +
							(depth === 0 ? ')' : '');
					} else {
						out += selector.slice(i, k);
					}
				} else {
					out += selector.slice(i, k);
				}
				i = k;
				continue;
			}
			out += selector.slice(i, nameEnd);
			i = nameEnd;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** Rewrite `#id`, `.class`, `[id=...]`, `[name=...]`, `[class=...]`, and `[data-...]` in a CSS selector list. */
export function obfuscateSelector(
	selector: string,
	key: string,
	markerPrefix = '',
): string {
	const ks = keyState(key);
	const cacheKey = markerPrefix ? `${markerPrefix}\0${selector}` : selector;
	const hit = ks.selCache.get(cacheKey);
	if (hit !== undefined) return hit;
	const result = transformSelector(selector, key, true, markerPrefix);
	evictOldest(ks.selCache, SEL_CACHE_LIMIT);
	ks.selCache.set(cacheKey, result);
	return result;
}

/** Reverse `obfuscateSelector` back to original selectors. */
export function deobfuscateSelector(selector: string, key: string): string {
	return transformSelector(selector, key, false, '');
}

const NESTED_AT_RULES = new Set([
	'media',
	'supports',
	'document',
	'-moz-document',
	'layer',
	'container',
	'scope',
	'starting-style',
]);

/** Find matching closing brace `}` for the `{` at `openIdx`; returns index after `}`. */
function findBlockEnd(css: string, openIdx: number): number {
	let depth = 1;
	let i = openIdx + 1;
	while (i < css.length && depth > 0) {
		const ch = css[i]!;
		if (ch === '"' || ch === "'") i = readCSSString(css, i);
		else if (ch === '/' && css[i + 1] === '*') i = readCSSComment(css, i);
		else if (ch === '\\') i += 2;
		else if (ch === '{') {
			depth++;
			i++;
		} else if (ch === '}') {
			depth--;
			i++;
		} else i++;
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
	const parts: string[] = [];
	let i = 0;
	const len = css.length;
	while (i < len) {
		const code = css.charCodeAt(i);
		if (isSpaceCode(code)) {
			const start = i++;
			while (i < len && isSpaceCode(css.charCodeAt(i))) i++;
			parts.push(css.slice(start, i));
			continue;
		}
		if (code === 47 && css.charCodeAt(i + 1) === 42) {
			const end = readCSSComment(css, i);
			parts.push(css.slice(i, end));
			i = end;
			continue;
		}
		if (code === 64) {
			const nameEnd = readCSSIdent(css, i + 1);
			const atName = css.slice(i + 1, nameEnd).toLowerCase();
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
				parts.push(css.slice(i, end));
				i = end;
				continue;
			}
			const blockEnd = findBlockEnd(css, j);
			const prelude = css.slice(i, j);
			if (NESTED_AT_RULES.has(atName)) {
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
				parts.push(
					transformedPrelude,
					'{',
					transformCSS(body, key, encode, markerPrefix),
					hasClose ? '}' : '',
				);
			} else {
				parts.push(css.slice(i, blockEnd));
			}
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
			parts.push(css.slice(i));
			break;
		}
		if (css.charCodeAt(j) !== 123) {
			parts.push(css.slice(i, j + 1));
			i = j + 1;
			continue;
		}
		const selectorText = css.slice(i, j);
		const blockEnd = findBlockEnd(css, j);
		// Call transformSelector directly so one-shot stylesheet rules do not
		// thrash selCache used by JS querySelector/matches calls.
		parts.push(transformSelector(selectorText, key, encode, markerPrefix));
		// Fast-path: 99% of CSS rules have no nested `{` inside their block.
		// When native CSS Nesting is present (`.card { &.active { ... } }`),
		// recurse into the block to transform nested selectors and at-rules.
		const innerClose =
			css.charCodeAt(blockEnd - 1) === 125 ? blockEnd - 1 : blockEnd;
		const nestedBrace = css.indexOf('{', j + 1);
		if (nestedBrace !== -1 && nestedBrace < innerClose) {
			parts.push(
				'{',
				transformCSS(css.slice(j + 1, innerClose), key, encode, markerPrefix),
				innerClose < blockEnd ? '}' : '',
			);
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
			parts.push(block);
		}
		i = blockEnd;
	}
	return parts.join('');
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
	const ks = keyState(key);
	const cacheKey = markerPrefix ? `${markerPrefix}\0${selector}` : selector;
	const hit = ks.dynSelCache.get(cacheKey);
	if (hit !== undefined) return hit;
	const filters: DynamicAttrFilter[] = [];
	const rewritten = obfuscateSelector(selector, key, markerPrefix);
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
				caseInsensitive: String(flag || '').toLowerCase() === 'i',
			});
			return `[${attr}]`;
		},
	);
	const result = { selector: relaxed, filters };
	evictOldest(ks.dynSelCache, SEL_CACHE_LIMIT);
	ks.dynSelCache.set(cacheKey, result);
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
