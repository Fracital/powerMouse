import { decodeBase64, encodeBase64 } from '../base64';

// Spec-faithful virtual Web Platform APIs for isolated realms (P0 Fetch, URL,
// Encoding, Storage, Navigator, Screen, History, Console, Performance, and
// Window helpers). Zero side effects on import and no host global mutations.

// ---------------------------------------------------------------------------
// 1. VirtualDOMException and internal helpers
// ---------------------------------------------------------------------------

const LEGACY_DOM_EXCEPTION_CODES: Readonly<Record<string, number>> = {
	IndexSizeError: 1,
	HierarchyRequestError: 3,
	WrongDocumentError: 4,
	InvalidCharacterError: 5,
	NoModificationAllowedError: 7,
	NotFoundError: 8,
	NotSupportedError: 9,
	InUseAttributeError: 10,
	InvalidStateError: 11,
	SyntaxError: 12,
	InvalidModificationError: 13,
	NamespaceError: 14,
	InvalidAccessError: 15,
	TypeMismatchError: 17,
	SecurityError: 18,
	NetworkError: 19,
	AbortError: 20,
	URLMismatchError: 21,
	QuotaExceededError: 22,
	TimeoutError: 23,
	InvalidNodeTypeError: 24,
	DataCloneError: 25,
};

export class VirtualDOMException extends Error {
	get [Symbol.toStringTag](): string {
		return 'DOMException';
	}

	readonly code: number;

	constructor(message = '', name = 'Error') {
		super(message);
		this.name = name;
		this.code = Object.prototype.hasOwnProperty.call(
			LEGACY_DOM_EXCEPTION_CODES,
			name,
		)
			? LEGACY_DOM_EXCEPTION_CODES[name]
			: 0;
	}
}

export interface VirtualEventLike {
	readonly type: string;
	target: unknown;
	currentTarget: unknown;
	readonly timeStamp: number;
	readonly lengthComputable?: boolean;
	readonly loaded?: number;
	readonly total?: number;
}

export type VirtualEventListener =
	| ((event: VirtualEventLike) => void)
	| { handleEvent(event: VirtualEventLike): void };

function toUint8ArrayCopy(data: ArrayBuffer | ArrayBufferView): Uint8Array {
	const out = new Uint8Array(data.byteLength);
	out.set(
		data instanceof ArrayBuffer
			? new Uint8Array(data)
			: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
	);
	return out;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
	let total = 0;
	for (const chunk of chunks) {
		total += chunk.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function createByteStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	const copy = new Uint8Array(bytes);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (copy.byteLength > 0) {
				controller.enqueue(copy);
			}
			controller.close();
		},
	});
}

const MP_BOUNDARY_RE = /boundary=(?:"([^"]+)"|([^;\s]+))/i;

function normalizeMimeType(raw: string): string {
	if (typeof raw === 'string') {
		switch (raw) {
			case '':
			case 'text/plain':
			case 'text/plain;charset=utf-8':
			case 'text/html':
			case 'text/css':
			case 'text/javascript':
			case 'application/json':
			case 'application/octet-stream':
			case 'application/javascript':
			case 'application/x-www-form-urlencoded':
			case 'image/png':
			case 'image/jpeg':
			case 'image/svg+xml':
			case 'image/webp':
			case 'image/gif':
				return raw;
			default:
				break;
		}
	}
	const lower = String(raw).toLowerCase();
	for (let i = 0; i < lower.length; i++) {
		const code = lower.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return '';
		}
	}
	return lower;
}

// ---------------------------------------------------------------------------
// 2. VirtualTextEncoder and VirtualTextDecoder
// ---------------------------------------------------------------------------

export interface VirtualTextEncoderEncodeIntoResult {
	read: number;
	written: number;
}

const HOST_TEXT_ENCODER =
	typeof TextEncoder === 'function' ? new TextEncoder() : null;

function encodeUtf8(input: string): Uint8Array {
	if (HOST_TEXT_ENCODER !== null) {
		return HOST_TEXT_ENCODER.encode(input);
	}
	const out: number[] = [];
	for (let i = 0; i < input.length; i++) {
		let codePoint = input.charCodeAt(i);
		if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
			if (i + 1 < input.length) {
				const low = input.charCodeAt(i + 1);
				if (low >= 0xdc00 && low <= 0xdfff) {
					codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
					i++;
				} else {
					codePoint = 0xfffd;
				}
			} else {
				codePoint = 0xfffd;
			}
		} else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
			codePoint = 0xfffd;
		}

		if (codePoint <= 0x7f) {
			out.push(codePoint);
		} else if (codePoint <= 0x7ff) {
			out.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
		} else if (codePoint <= 0xffff) {
			out.push(
				0xe0 | (codePoint >> 12),
				0x80 | ((codePoint >> 6) & 0x3f),
				0x80 | (codePoint & 0x3f),
			);
		} else {
			out.push(
				0xf0 | (codePoint >> 18),
				0x80 | ((codePoint >> 12) & 0x3f),
				0x80 | ((codePoint >> 6) & 0x3f),
				0x80 | (codePoint & 0x3f),
			);
		}
	}
	return new Uint8Array(out);
}

const HOST_TEXT_DECODER_UTF8 =
	typeof globalThis.TextDecoder === 'function'
		? new globalThis.TextDecoder('utf-8')
		: null;
const HOST_TEXT_DECODER_UTF8_KEEP_BOM =
	typeof globalThis.TextDecoder === 'function'
		? new globalThis.TextDecoder('utf-8', { ignoreBOM: true })
		: null;

function splitTrailingUtf8(bytes: Uint8Array, start: number): number {
	const len = bytes.byteLength;
	if (len <= start || bytes[len - 1] < 0x80) return len;
	const minPos = Math.max(start, len - 3);
	for (let p = len - 1; p >= minPos; p--) {
		const b0 = bytes[p];
		if (b0 < 0x80) return len;
		if (b0 < 0xc2) continue;
		if (b0 > 0xf4) return len;
		const rem = len - p;
		if (b0 <= 0xdf) {
			return rem < 2 ? p : len;
		}
		if (b0 <= 0xef) {
			if (rem >= 3) return len;
			if (rem === 2) {
				const b1 = bytes[p + 1];
				const minB1 = b0 === 0xe0 ? 0xa0 : 0x80;
				const maxB1 = b0 === 0xed ? 0x9f : 0xbf;
				if (b1 < minB1 || b1 > maxB1) return len;
			}
			return p;
		}
		if (rem >= 4) return len;
		if (rem >= 2) {
			const b1 = bytes[p + 1];
			const minB1 = b0 === 0xf0 ? 0x90 : 0x80;
			const maxB1 = b0 === 0xf4 ? 0x8f : 0xbf;
			if (b1 < minB1 || b1 > maxB1) return len;
		}
		if (rem === 3) {
			const b2 = bytes[p + 2];
			if (b2 < 0x80 || b2 > 0xbf) return len;
		}
		return p;
	}
	return len;
}

export class VirtualTextEncoder {
	get [Symbol.toStringTag](): string {
		return 'TextEncoder';
	}

	readonly encoding = 'utf-8';

	encode(input = ''): Uint8Array {
		const str = String(input);
		return HOST_TEXT_ENCODER ? HOST_TEXT_ENCODER.encode(str) : encodeUtf8(str);
	}

	encodeInto(
		source: string,
		destination: Uint8Array,
	): VirtualTextEncoderEncodeIntoResult {
		const str = String(source);
		if (
			HOST_TEXT_ENCODER !== null &&
			typeof HOST_TEXT_ENCODER.encodeInto === 'function'
		) {
			return HOST_TEXT_ENCODER.encodeInto(str, destination);
		}
		let read = 0;
		let written = 0;
		const limit = destination.byteLength;

		for (let i = 0; i < str.length; i++) {
			let codePoint = str.charCodeAt(i);
			let units = 1;
			if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
				if (i + 1 < str.length) {
					const low = str.charCodeAt(i + 1);
					if (low >= 0xdc00 && low <= 0xdfff) {
						codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
						units = 2;
					} else {
						codePoint = 0xfffd;
					}
				} else {
					codePoint = 0xfffd;
				}
			} else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
				codePoint = 0xfffd;
			}

			const needed =
				codePoint <= 0x7f
					? 1
					: codePoint <= 0x7ff
						? 2
						: codePoint <= 0xffff
							? 3
							: 4;
			if (written + needed > limit) {
				break;
			}

			if (needed === 1) {
				destination[written++] = codePoint;
			} else if (needed === 2) {
				destination[written++] = 0xc0 | (codePoint >> 6);
				destination[written++] = 0x80 | (codePoint & 0x3f);
			} else if (needed === 3) {
				destination[written++] = 0xe0 | (codePoint >> 12);
				destination[written++] = 0x80 | ((codePoint >> 6) & 0x3f);
				destination[written++] = 0x80 | (codePoint & 0x3f);
			} else {
				destination[written++] = 0xf0 | (codePoint >> 18);
				destination[written++] = 0x80 | ((codePoint >> 12) & 0x3f);
				destination[written++] = 0x80 | ((codePoint >> 6) & 0x3f);
				destination[written++] = 0x80 | (codePoint & 0x3f);
			}

			read += units;
			if (units === 2) {
				i++;
			}
		}

		return { read, written };
	}
}

export interface VirtualTextDecoderOptions {
	fatal?: boolean;
	ignoreBOM?: boolean;
}

export interface VirtualTextDecodeOptions {
	stream?: boolean;
}

const DECODER_LABEL_MAP: Readonly<Record<string, string>> = {
	'unicode-1-1-utf-8': 'utf-8',
	unicode11utf8: 'utf-8',
	unicode20utf8: 'utf-8',
	'utf-8': 'utf-8',
	utf8: 'utf-8',
	'x-unicode20utf8': 'utf-8',
	'ansi_x3.4-1968': 'windows-1252',
	ascii: 'windows-1252',
	cp1252: 'windows-1252',
	cp819: 'windows-1252',
	csisolatin1: 'windows-1252',
	ibm819: 'windows-1252',
	'iso-8859-1': 'windows-1252',
	'iso-ir-100': 'windows-1252',
	'iso8859-1': 'windows-1252',
	iso88591: 'windows-1252',
	'iso_8859-1': 'windows-1252',
	'iso_8859-1:1987': 'windows-1252',
	l1: 'windows-1252',
	latin1: 'windows-1252',
	'us-ascii': 'windows-1252',
	'windows-1252': 'windows-1252',
	'x-cp1252': 'windows-1252',
	'utf-16': 'utf-16le',
	'utf-16le': 'utf-16le',
	'utf-16be': 'utf-16be',
};

// Windows-1252 0x80..0x9F mappings per WHATWG Encoding Standard.
const WINDOWS_1252_EXTRA: readonly number[] = [
	0x20ac, 0x0081, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
	0x2030, 0x0160, 0x2039, 0x0152, 0x008d, 0x017d, 0x008f, 0x0090, 0x2018,
	0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161,
	0x203a, 0x0153, 0x009d, 0x017e, 0x0178,
];

const HOST_TEXT_DECODERS = new Map<string, TextDecoder | null>();

function getHostTextDecoder(label: string): TextDecoder | null {
	let dec = HOST_TEXT_DECODERS.get(label);
	if (dec !== undefined) return dec;
	try {
		dec =
			typeof globalThis.TextDecoder === 'function'
				? new globalThis.TextDecoder(label)
				: null;
	} catch {
		dec = null;
	}
	HOST_TEXT_DECODERS.set(label, dec);
	return dec;
}

export class VirtualTextDecoder {
	get [Symbol.toStringTag](): string {
		return 'TextDecoder';
	}

	readonly encoding: string;
	readonly fatal: boolean;
	readonly ignoreBOM: boolean;
	#bomSeen = false;
	#pending: number[] = [];

	constructor(label = 'utf-8', options: VirtualTextDecoderOptions | null = {}) {
		const raw = String(label);
		const canonical =
			raw === 'utf-8' || raw === 'UTF-8' || raw === 'utf8'
				? 'utf-8'
				: (() => {
						const normalized = raw.trim().toLowerCase();
						return Object.prototype.hasOwnProperty.call(
							DECODER_LABEL_MAP,
							normalized,
						)
							? DECODER_LABEL_MAP[normalized]
							: undefined;
					})();
		if (!canonical) {
			throw new RangeError(
				`The encoding label provided ('${raw}') is invalid.`,
			);
		}
		const opts = options ?? {};
		this.encoding = canonical;
		this.fatal = Boolean(opts.fatal);
		this.ignoreBOM = Boolean(opts.ignoreBOM);
	}

	decode(
		input?: ArrayBuffer | ArrayBufferView,
		options?: VirtualTextDecodeOptions | null,
	): string {
		const stream = Boolean(options?.stream);
		let bytes: Uint8Array;
		if (input === undefined) {
			bytes = new Uint8Array(0);
		} else if (input instanceof Uint8Array) {
			bytes = input;
		} else if (input instanceof ArrayBuffer) {
			bytes = new Uint8Array(input);
		} else if (ArrayBuffer.isView(input)) {
			bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		} else {
			throw new TypeError(
				'Failed to execute decode: input must be an ArrayBuffer or ArrayBufferView.',
			);
		}

		let combined: Uint8Array;
		if (this.#pending.length > 0) {
			combined = new Uint8Array(this.#pending.length + bytes.byteLength);
			combined.set(this.#pending, 0);
			combined.set(bytes, this.#pending.length);
			this.#pending = [];
		} else {
			combined = bytes;
		}

		try {
			if (this.encoding === 'utf-8') {
				if (!this.fatal && HOST_TEXT_DECODER_UTF8_KEEP_BOM) {
					if (!stream) {
						if (!this.ignoreBOM && !this.#bomSeen && HOST_TEXT_DECODER_UTF8) {
							return HOST_TEXT_DECODER_UTF8.decode(combined);
						}
						return HOST_TEXT_DECODER_UTF8_KEEP_BOM.decode(combined);
					}
					const len = combined.byteLength;
					let start = 0;
					if (!this.#bomSeen) {
						if (len > 0 && len < 3) {
							const matchesPrefix =
								(len === 1 && combined[0] === 0xef) ||
								(len === 2 && combined[0] === 0xef && combined[1] === 0xbb);
							if (matchesPrefix) {
								const copy = new Array<number>(len);
								for (let k = 0; k < len; k++) copy[k] = combined[k];
								this.#pending = copy;
								return '';
							}
						}
						if (
							len >= 3 &&
							combined[0] === 0xef &&
							combined[1] === 0xbb &&
							combined[2] === 0xbf
						) {
							this.#bomSeen = true;
							if (!this.ignoreBOM) {
								start = 3;
							}
						} else if (len > 0) {
							this.#bomSeen = true;
						}
					}
					const end = splitTrailingUtf8(combined, start);
					if (end < len) {
						const rem = len - end;
						const pending = new Array<number>(rem);
						for (let i = 0; i < rem; i++) {
							pending[i] = combined[end + i];
						}
						this.#pending = pending;
					}
					if (end === start) return '';
					return HOST_TEXT_DECODER_UTF8_KEEP_BOM.decode(
						start === 0 && end === len
							? combined
							: combined.subarray(start, end),
					);
				}
				return this.#decodeUtf8(combined, stream);
			}
			if (this.encoding === 'windows-1252') {
				if (!stream && !this.fatal) {
					const host = getHostTextDecoder('windows-1252');
					if (host) return host.decode(combined);
				}
				return this.#decodeWindows1252(combined);
			}
			if (!stream && !this.fatal && !this.ignoreBOM && !this.#bomSeen) {
				const host = getHostTextDecoder(this.encoding);
				if (host) return host.decode(combined);
			}
			return this.#decodeUtf16(combined, this.encoding === 'utf-16be', stream);
		} finally {
			if (!stream) {
				this.#bomSeen = false;
				this.#pending = [];
			}
		}
	}

	#decodeWindows1252(bytes: Uint8Array): string {
		let out = '';
		for (let i = 0; i < bytes.byteLength; i++) {
			const b = bytes[i];
			if (b >= 0x80 && b <= 0x9f) {
				out += String.fromCharCode(WINDOWS_1252_EXTRA[b - 0x80]);
			} else {
				out += String.fromCharCode(b);
			}
		}
		return out;
	}

	#decodeUtf16(bytes: Uint8Array, bigEndian: boolean, stream: boolean): string {
		let len = bytes.byteLength;
		if (len % 2 === 1) {
			if (stream) {
				this.#pending = [bytes[len - 1]];
				len -= 1;
			} else if (this.fatal) {
				throw new TypeError(
					'The encoded data was not valid for encoding utf-16.',
				);
			} else {
				len -= 1;
			}
		}

		let out = '';
		let i = 0;
		if (!this.#bomSeen && len >= 2) {
			const first = bigEndian
				? (bytes[0] << 8) | bytes[1]
				: bytes[0] | (bytes[1] << 8);
			this.#bomSeen = true;
			if (!this.ignoreBOM && first === 0xfeff) {
				i = 2;
			}
		}

		for (; i < len; i += 2) {
			const unit = bigEndian
				? (bytes[i] << 8) | bytes[i + 1]
				: bytes[i] | (bytes[i + 1] << 8);
			out += String.fromCharCode(unit);
		}
		if (!stream && bytes.byteLength % 2 === 1) {
			out += '\uFFFD';
		}
		return out;
	}

	#decodeUtf8(bytes: Uint8Array, stream: boolean): string {
		let out = '';
		let i = 0;
		const len = bytes.byteLength;

		if (!this.#bomSeen) {
			if (stream && len > 0 && len < 3) {
				const matchesPrefix =
					(len === 1 && bytes[0] === 0xef) ||
					(len === 2 && bytes[0] === 0xef && bytes[1] === 0xbb);
				if (matchesPrefix) {
					const copy = new Array<number>(len);
					for (let k = 0; k < len; k++) copy[k] = bytes[k];
					this.#pending = copy;
					return '';
				}
			}
			if (
				len >= 3 &&
				bytes[0] === 0xef &&
				bytes[1] === 0xbb &&
				bytes[2] === 0xbf
			) {
				this.#bomSeen = true;
				if (!this.ignoreBOM) {
					i = 3;
				}
			} else if (len > 0) {
				this.#bomSeen = true;
			}
		}

		while (i < len) {
			const b0 = bytes[i];
			if (b0 <= 0x7f) {
				out += String.fromCharCode(b0);
				i++;
				continue;
			}

			let expected: number;
			let minCp: number;
			let cp: number;
			if (b0 >= 0xc2 && b0 <= 0xdf) {
				expected = 2;
				minCp = 0x80;
				cp = b0 & 0x1f;
			} else if (b0 >= 0xe0 && b0 <= 0xef) {
				expected = 3;
				minCp = 0x800;
				cp = b0 & 0x0f;
			} else if (b0 >= 0xf0 && b0 <= 0xf4) {
				expected = 4;
				minCp = 0x10000;
				cp = b0 & 0x07;
			} else {
				if (this.fatal) {
					throw new TypeError(
						'The encoded data was not valid for encoding utf-8.',
					);
				}
				out += '\uFFFD';
				i++;
				continue;
			}

			if (i + expected > len) {
				// Validate already-available continuation bytes before buffering.
				let validPrefix = true;
				for (let k = 1; i + k < len; k++) {
					const bk = bytes[i + k];
					if ((bk & 0xc0) !== 0x80) {
						validPrefix = false;
						break;
					}
					if (k === 1) {
						if (b0 === 0xe0 && bk < 0xa0) validPrefix = false;
						if (b0 === 0xed && bk > 0x9f) validPrefix = false;
						if (b0 === 0xf0 && bk < 0x90) validPrefix = false;
						if (b0 === 0xf4 && bk > 0x8f) validPrefix = false;
					}
				}
				if (stream && validPrefix) {
					const tailLen = len - i;
					const copy = new Array<number>(tailLen);
					for (let k = 0; k < tailLen; k++) copy[k] = bytes[i + k];
					this.#pending = copy;
					break;
				}
				if (this.fatal) {
					throw new TypeError(
						'The encoded data was not valid for encoding utf-8.',
					);
				}
				out += '\uFFFD';
				i++;
				continue;
			}

			let valid = true;
			let consumed = 1;
			for (let k = 1; k < expected; k++) {
				const bk = bytes[i + k];
				if ((bk & 0xc0) !== 0x80) {
					valid = false;
					break;
				}
				if (k === 1) {
					if (b0 === 0xe0 && bk < 0xa0) {
						valid = false;
						break;
					}
					if (b0 === 0xed && bk > 0x9f) {
						valid = false;
						break;
					}
					if (b0 === 0xf0 && bk < 0x90) {
						valid = false;
						break;
					}
					if (b0 === 0xf4 && bk > 0x8f) {
						valid = false;
						break;
					}
				}
				cp = (cp << 6) | (bk & 0x3f);
				consumed++;
			}

			if (
				!valid ||
				cp < minCp ||
				cp > 0x10ffff ||
				(cp >= 0xd800 && cp <= 0xdfff)
			) {
				if (this.fatal) {
					throw new TypeError(
						'The encoded data was not valid for encoding utf-8.',
					);
				}
				out += '\uFFFD';
				i += consumed;
				continue;
			}

			if (cp <= 0xffff) {
				out += String.fromCharCode(cp);
			} else {
				const adj = cp - 0x10000;
				out += String.fromCharCode(
					0xd800 + (adj >> 10),
					0xdc00 + (adj & 0x3ff),
				);
			}
			i += expected;
		}

		return out;
	}
}

// ---------------------------------------------------------------------------
// 3. virtualAtob, virtualBtoa, virtualStructuredClone
// ---------------------------------------------------------------------------

const B64_BODY_RE = /^[A-Za-z0-9+/]*$/;
const B64_WS_STRIP_RE = /[ \t\n\f\r]+/g;
let b64AsciiDecoder: TextDecoder | null | undefined;

export function virtualBtoa(data: string): string {
	const str = String(data);
	const len = str.length;
	const bytes = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const code = str.charCodeAt(i);
		if (code > 0xff) {
			throw new VirtualDOMException(
				'The string to be encoded contains characters outside of the Latin1 range.',
				'InvalidCharacterError',
			);
		}
		bytes[i] = code;
	}
	return encodeBase64(bytes);
}

export function virtualAtob(data: string): string {
	const raw = String(data);
	let cleaned =
		raw.includes(' ') ||
		raw.includes('\n') ||
		raw.includes('\r') ||
		raw.includes('\t') ||
		raw.includes('\f')
			? raw.replace(B64_WS_STRIP_RE, '')
			: raw;
	if (cleaned.length % 4 === 0) {
		if (cleaned.endsWith('==')) cleaned = cleaned.slice(0, -2);
		else if (cleaned.endsWith('=')) cleaned = cleaned.slice(0, -1);
	}
	if (cleaned.length % 4 === 1 || !B64_BODY_RE.test(cleaned)) {
		throw new VirtualDOMException(
			'The string to be decoded is not correctly encoded.',
			'InvalidCharacterError',
		);
	}
	if (cleaned.length === 0) return '';
	const bytes = decodeBase64(cleaned);
	const len = bytes.length;
	if (len >= 32) {
		const main = len & ~3;
		let hi = 0;
		for (let i = 0; i < main; i += 4) {
			hi |= bytes[i] | bytes[i + 1] | bytes[i + 2] | bytes[i + 3];
		}
		for (let i = main; i < len; i++) {
			hi |= bytes[i];
		}
		if ((hi & 0x80) === 0) {
			if (b64AsciiDecoder === undefined) {
				b64AsciiDecoder =
					typeof TextDecoder === 'function' ? new TextDecoder('utf-8') : null;
			}
			if (b64AsciiDecoder !== null) return b64AsciiDecoder.decode(bytes);
		}
	}
	if (len <= 8192) {
		return String.fromCharCode.apply(null, bytes as unknown as number[]);
	}
	const chunks: string[] = [];
	for (let i = 0; i < len; i += 8192) {
		chunks.push(
			String.fromCharCode.apply(
				null,
				bytes.subarray(i, Math.min(i + 8192, len)) as unknown as number[],
			),
		);
	}
	return chunks.join('');
}

export interface VirtualStructuredCloneOptions {
	transfer?: Iterable<ArrayBuffer>;
}

function detachArrayBuffer(buf: ArrayBuffer): void {
	if ((buf as ArrayBuffer & { detached?: boolean }).detached === true) return;
	const transferable = buf as ArrayBuffer & {
		transfer?: (newByteLength?: number) => ArrayBuffer;
	};
	if (typeof transferable.transfer === 'function') {
		transferable.transfer();
	} else if (typeof globalThis.structuredClone === 'function') {
		globalThis.structuredClone(buf, { transfer: [buf] });
	}
}

function cloneArrayBuffer(
	buf: ArrayBuffer,
	memo: Map<unknown, unknown>,
): ArrayBuffer {
	if (memo.has(buf)) {
		return memo.get(buf) as ArrayBuffer;
	}
	if ((buf as ArrayBuffer & { detached?: boolean }).detached === true) {
		throw new VirtualDOMException(
			'Cannot clone a detached ArrayBuffer.',
			'DataCloneError',
		);
	}
	const copy = buf.slice(0);
	memo.set(buf, copy);
	return copy;
}

function cloneValueInternal(
	value: unknown,
	memo: Map<unknown, unknown>,
): unknown {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'boolean' ||
		typeof value === 'number' ||
		typeof value === 'bigint' ||
		typeof value === 'string'
	) {
		return value;
	}

	if (typeof value === 'symbol' || typeof value === 'function') {
		throw new VirtualDOMException(
			`Value of type ${typeof value} could not be cloned.`,
			'DataCloneError',
		);
	}

	if (memo.has(value)) {
		return memo.get(value);
	}

	if (value instanceof Date) {
		const d = new Date(value.getTime());
		memo.set(value, d);
		return d;
	}

	if (value instanceof RegExp) {
		const r = new RegExp(value.source, value.flags);
		memo.set(value, r);
		return r;
	}

	if (value instanceof ArrayBuffer) {
		return cloneArrayBuffer(value, memo);
	}

	if (ArrayBuffer.isView(value)) {
		const isDataView = value instanceof DataView;
		const byteOffset = value.byteOffset;
		const byteLength = value.byteLength;
		const length = isDataView ? 0 : (value as Uint8Array).length;
		const clonedBuf = cloneArrayBuffer(value.buffer as ArrayBuffer, memo);
		let view: ArrayBufferView;
		if (isDataView) {
			view = new DataView(clonedBuf, byteOffset, byteLength);
		} else {
			const Ctor = value.constructor as new (
				buffer: ArrayBuffer,
				byteOffset: number,
				length: number,
			) => ArrayBufferView;
			view = new Ctor(clonedBuf, byteOffset, length);
		}
		memo.set(value, view);
		return view;
	}

	if (value instanceof VirtualFile) {
		const cloned = new VirtualFile([value._rawBytes().slice(0)], value.name, {
			type: value.type,
			lastModified: value.lastModified,
			webkitRelativePath: value.webkitRelativePath,
		});
		memo.set(value, cloned);
		return cloned;
	}

	if (value instanceof VirtualBlob) {
		const cloned = new VirtualBlob([value._rawBytes().slice(0)], {
			type: value.type,
		});
		memo.set(value, cloned);
		return cloned;
	}

	if (value instanceof VirtualDOMException) {
		const err = new VirtualDOMException(value.message, value.name);
		if (value.stack !== undefined) err.stack = value.stack;
		memo.set(value, err);
		return err;
	}

	if (value instanceof Error) {
		let err: Error;
		switch (value.name) {
			case 'TypeError':
				err = new TypeError(value.message);
				break;
			case 'RangeError':
				err = new RangeError(value.message);
				break;
			case 'SyntaxError':
				err = new SyntaxError(value.message);
				break;
			case 'ReferenceError':
				err = new ReferenceError(value.message);
				break;
			case 'URIError':
				err = new URIError(value.message);
				break;
			case 'EvalError':
				err = new EvalError(value.message);
				break;
			default:
				err = new Error(value.message);
				if (value.name !== 'Error') err.name = value.name;
		}
		if (value.stack !== undefined) err.stack = value.stack;
		memo.set(value, err);
		if (
			'cause' in value &&
			(value as Error & { cause?: unknown }).cause !== undefined
		) {
			(err as Error & { cause?: unknown }).cause = cloneValueInternal(
				(value as Error & { cause?: unknown }).cause,
				memo,
			);
		}
		return err;
	}

	if (value instanceof Map) {
		const map = new Map();
		memo.set(value, map);
		for (const [k, v] of value.entries()) {
			map.set(cloneValueInternal(k, memo), cloneValueInternal(v, memo));
		}
		return map;
	}

	if (value instanceof Set) {
		const set = new Set();
		memo.set(value, set);
		for (const v of value.values()) {
			set.add(cloneValueInternal(v, memo));
		}
		return set;
	}

	if (Array.isArray(value)) {
		const len = value.length;
		const arr = new Array(len);
		memo.set(value, arr);
		const keys = Object.keys(value);
		if (
			keys.length === len &&
			(len === 0 || keys[len - 1] === '' + (len - 1))
		) {
			for (let i = 0; i < len; i++) {
				arr[i] = cloneValueInternal(value[i], memo);
			}
			return arr;
		}
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			const idx = Number(key);
			if (Number.isInteger(idx) && idx >= 0) {
				arr[idx] = cloneValueInternal(value[idx], memo);
			} else {
				const cloned = cloneValueInternal(
					(value as unknown as Record<string, unknown>)[key],
					memo,
				);
				if (key === '__proto__') {
					Object.defineProperty(arr, key, {
						value: cloned,
						enumerable: true,
						writable: true,
						configurable: true,
					});
				} else {
					(arr as unknown as Record<string, unknown>)[key] = cloned;
				}
			}
		}
		return arr;
	}

	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) {
		// Boxed primitives are cloneable per HTML structured clone spec.
		if (value instanceof Boolean) {
			const b = new Boolean(value.valueOf());
			memo.set(value, b);
			return b;
		}
		if (value instanceof Number) {
			const n = new Number(value.valueOf());
			memo.set(value, n);
			return n;
		}
		if (value instanceof String) {
			const s = new String(value.valueOf());
			memo.set(value, s);
			return s;
		}
	}

	const obj: Record<string, unknown> =
		proto === null ? Object.create(null) : {};
	memo.set(value, obj);
	const valRec = value as Record<string, unknown>;
	for (const key in valRec) {
		if (!Object.prototype.hasOwnProperty.call(valRec, key)) continue;
		const cloned = cloneValueInternal(valRec[key], memo);
		if (key === '__proto__') {
			Object.defineProperty(obj, key, {
				value: cloned,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		} else {
			obj[key] = cloned;
		}
	}
	return obj;
}

export function virtualStructuredClone<T>(
	value: T,
	options?: VirtualStructuredCloneOptions,
): T {
	const transferred = new Set<ArrayBuffer>();
	const transfer = options?.transfer;
	if (transfer) {
		for (const item of transfer) {
			if (!(item instanceof ArrayBuffer)) {
				throw new VirtualDOMException(
					'Transfer list contains a non-transferable object.',
					'DataCloneError',
				);
			}
			if (transferred.has(item)) {
				throw new VirtualDOMException(
					'Transfer list contains duplicate ArrayBuffer.',
					'DataCloneError',
				);
			}
			transferred.add(item);
		}
	}
	const memo = new Map<unknown, unknown>();
	const cloned = cloneValueInternal(value, memo) as T;
	for (const buf of transferred) {
		detachArrayBuffer(buf);
	}
	return cloned;
}

// ---------------------------------------------------------------------------
// 4. VirtualURLSearchParams and VirtualURL
// ---------------------------------------------------------------------------

let formUtf8Decoder: VirtualTextDecoder | null = null;

function isFormUnreservedCode(c: number): boolean {
	return (
		c === 0x2a ||
		c === 0x2d ||
		c === 0x2e ||
		(c >= 0x30 && c <= 0x39) ||
		(c >= 0x41 && c <= 0x5a) ||
		c === 0x5f ||
		(c >= 0x61 && c <= 0x7a)
	);
}

function hexDigitVal(c: number): number {
	if (c >= 48 && c <= 57) return c - 48;
	if (c >= 65 && c <= 70) return c - 55;
	if (c >= 97 && c <= 102) return c - 87;
	return -1;
}

let formDecodeScratch: Uint8Array | null = null;

function decodeFormUrlEncodedComponent(raw: string): string {
	const len = raw.length;
	let hasPlus = false;
	let needsSlow = false;
	let hasNonAscii = false;
	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (c === 43) {
			hasPlus = true;
		} else if (c === 37) {
			needsSlow = true;
		} else if (c >= 0x80) {
			needsSlow = true;
			hasNonAscii = true;
			break;
		}
	}
	if (!needsSlow) {
		if (!hasPlus) return raw;
		let idx = raw.indexOf('+');
		if (idx === -1) return raw;
		let out = '';
		let last = 0;
		while (idx !== -1) {
			out += raw.slice(last, idx) + ' ';
			last = idx + 1;
			idx = raw.indexOf('+', last);
		}
		return out + raw.slice(last);
	}
	if (!hasNonAscii) {
		const bytes =
			len <= 256
				? (formDecodeScratch ??= new Uint8Array(256))
				: new Uint8Array(len);
		let outLen = 0;
		for (let i = 0; i < len; i++) {
			const c = raw.charCodeAt(i);
			if (c === 43) {
				bytes[outLen++] = 32;
			} else if (c === 37 && i + 2 < len) {
				const d0 = hexDigitVal(raw.charCodeAt(i + 1));
				const d1 = hexDigitVal(raw.charCodeAt(i + 2));
				if (d0 >= 0 && d1 >= 0) {
					bytes[outLen++] = (d0 << 4) | d1;
					i += 2;
				} else {
					bytes[outLen++] = 37;
				}
			} else {
				bytes[outLen++] = c;
			}
		}
		const slice = outLen === bytes.length ? bytes : bytes.subarray(0, outLen);
		return HOST_TEXT_DECODER_UTF8
			? HOST_TEXT_DECODER_UTF8.decode(slice)
			: (formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(slice);
	}
	const bytes: number[] = [];
	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (c === 43) {
			bytes.push(32);
		} else if (c === 37 && i + 2 < len) {
			const d0 = hexDigitVal(raw.charCodeAt(i + 1));
			const d1 = hexDigitVal(raw.charCodeAt(i + 2));
			if (d0 >= 0 && d1 >= 0) {
				bytes.push((d0 << 4) | d1);
				i += 2;
			} else {
				bytes.push(37);
			}
		} else if (c < 0x80) {
			bytes.push(c);
		} else {
			let ch = raw[i];
			if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
				const lo = raw.charCodeAt(i + 1);
				if (lo >= 0xdc00 && lo <= 0xdfff) {
					ch = raw.slice(i, i + 2);
					i++;
				}
			}
			const encoded = encodeUtf8(ch);
			for (let j = 0; j < encoded.length; j++) {
				bytes.push(encoded[j]);
			}
		}
	}
	return (formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(
		new Uint8Array(bytes),
	);
}

const HEX_UPPER = '0123456789ABCDEF';

function encodeFormUrlEncodedComponent(str: string): string {
	const len = str.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = str.charCodeAt(i);
		if (isFormUnreservedCode(c)) continue;
		if (c < 0x80) {
			if (i > start) out += str.slice(start, i);
			out +=
				c === 0x20
					? '+'
					: '%' + HEX_UPPER[(c >>> 4) & 0xf] + HEX_UPPER[c & 0xf];
			start = i + 1;
			continue;
		}
		if (i > start) out += str.slice(start, i);
		const bytes = encodeUtf8(str.slice(i));
		for (let j = 0; j < bytes.byteLength; j++) {
			const b = bytes[j];
			if (b === 0x20) {
				out += '+';
			} else if (isFormUnreservedCode(b)) {
				out += String.fromCharCode(b);
			} else {
				out += '%' + HEX_UPPER[(b >>> 4) & 0xf] + HEX_UPPER[b & 0xf];
			}
		}
		return out;
	}
	if (start === 0) return str;
	return start < len ? out + str.slice(start) : out;
}

export type VirtualURLSearchParamsInit =
	| string
	| string[][]
	| Record<string, string>
	| VirtualURLSearchParams
	| Iterable<[string, string]>;

export class VirtualURLSearchParams {
	#entries: Array<[string, string]> = [];
	#onChange: (() => void) | null = null;

	constructor(init?: VirtualURLSearchParamsInit | null) {
		if (init === undefined || init === null || init === '') {
			return;
		}
		if (typeof init === 'string') {
			this.#parseString(init);
		} else if (init instanceof VirtualURLSearchParams) {
			const src = init.#entries;
			const n = src.length;
			const copy: Array<[string, string]> = new Array(n);
			for (let i = 0; i < n; i++) {
				const entry = src[i];
				copy[i] = [entry[0], entry[1]];
			}
			this.#entries = copy;
		} else if (Symbol.iterator in Object(init)) {
			for (const pair of init as Iterable<string[]>) {
				const arr = Array.isArray(pair) ? pair : Array.from(pair);
				if (arr.length !== 2) {
					throw new TypeError(
						'Failed to construct URLSearchParams: Sequence initializer must only contain pair elements.',
					);
				}
				this.#entries.push([String(arr[0]), String(arr[1])]);
			}
		} else if (typeof init === 'object' && init !== null) {
			const rec = init as Record<string, string>;
			for (const key in rec) {
				if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
				this.#entries.push([key, String(rec[key])]);
			}
		} else {
			this.#parseString(String(init));
		}
	}

	/** @internal */
	_bind(onChange: () => void): void {
		this.#onChange = onChange;
	}

	/** @internal */
	_resetFromQuery(query: string): void {
		this.#entries = [];
		this.#parseString(query);
	}

	#parseString(raw: string): void {
		const len = raw.length;
		let pos = len > 0 && raw.charCodeAt(0) === 63 ? 1 : 0;
		if (pos >= len) return;
		while (pos < len) {
			let amp = raw.indexOf('&', pos);
			if (amp === -1) amp = len;
			if (amp > pos) {
				const eq = raw.indexOf('=', pos);
				if (eq === -1 || eq >= amp) {
					this.#entries.push([
						decodeFormUrlEncodedComponent(raw.slice(pos, amp)),
						'',
					]);
				} else {
					this.#entries.push([
						decodeFormUrlEncodedComponent(raw.slice(pos, eq)),
						decodeFormUrlEncodedComponent(raw.slice(eq + 1, amp)),
					]);
				}
			}
			pos = amp + 1;
		}
	}

	#notify(): void {
		if (this.#onChange) {
			this.#onChange();
		}
	}

	get size(): number {
		return this.#entries.length;
	}

	append(name: string, value: string): void {
		this.#entries.push([String(name), String(value)]);
		this.#notify();
	}

	delete(name: string, value?: string): void {
		const targetName = String(name);
		const hasValue = value !== undefined;
		const targetValue = hasValue ? String(value) : '';
		const entries = this.#entries;
		const n = entries.length;
		let write = 0;
		for (let i = 0; i < n; i++) {
			const entry = entries[i];
			if (entry[0] === targetName && (!hasValue || entry[1] === targetValue))
				continue;
			if (write !== i) entries[write] = entry;
			write++;
		}
		if (write !== n) {
			entries.length = write;
			this.#notify();
		}
	}

	get(name: string): string | null {
		const targetName = String(name);
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			if (entries[i][0] === targetName) return entries[i][1];
		}
		return null;
	}

	getAll(name: string): string[] {
		const targetName = String(name);
		const result: string[] = [];
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			if (entries[i][0] === targetName) result.push(entries[i][1]);
		}
		return result;
	}

	has(name: string, value?: string): boolean {
		const targetName = String(name);
		const hasValue = value !== undefined;
		const targetValue = hasValue ? String(value) : '';
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry[0] === targetName && (!hasValue || entry[1] === targetValue)) {
				return true;
			}
		}
		return false;
	}

	set(name: string, value: string): void {
		const targetName = String(name);
		const targetValue = String(value);
		const entries = this.#entries;
		let writeIdx = 0;
		let found = false;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry[0] === targetName) {
				if (!found) {
					entry[1] = targetValue;
					entries[writeIdx++] = entry;
					found = true;
				}
			} else {
				if (writeIdx !== i) entries[writeIdx] = entry;
				writeIdx++;
			}
		}
		if (!found) {
			entries.push([targetName, targetValue]);
		} else {
			entries.length = writeIdx;
		}
		this.#notify();
	}

	sort(): void {
		const entries = this.#entries;
		if (entries.length > 1) {
			let sorted = true;
			for (let i = 1; i < entries.length; i++) {
				if (entries[i][0] < entries[i - 1][0]) {
					sorted = false;
					break;
				}
			}
			if (!sorted) {
				entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
			}
		}
		this.#notify();
	}

	toString(): string {
		const entries = this.#entries;
		const len = entries.length;
		if (len === 0) return '';
		let out = '';
		for (let i = 0; i < len; i++) {
			if (i > 0) out += '&';
			const entry = entries[i];
			out +=
				encodeFormUrlEncodedComponent(entry[0]) +
				'=' +
				encodeFormUrlEncodedComponent(entry[1]);
		}
		return out;
	}

	*entries(): IterableIterator<[string, string]> {
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			yield [entry[0], entry[1]];
		}
	}

	*keys(): IterableIterator<string> {
		for (const entry of this.#entries) {
			yield entry[0];
		}
	}

	*values(): IterableIterator<string> {
		for (const entry of this.#entries) {
			yield entry[1];
		}
	}

	forEach(
		callback: (
			value: string,
			key: string,
			parent: VirtualURLSearchParams,
		) => void,
		thisArg?: unknown,
	): void {
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			callback.call(thisArg, entry[1], entry[0], this);
		}
	}

	declare [Symbol.iterator]: () => IterableIterator<[string, string]>;

	get [Symbol.toStringTag](): string {
		return 'URLSearchParams';
	}
}

VirtualURLSearchParams.prototype[Symbol.iterator] =
	VirtualURLSearchParams.prototype.entries;

export class VirtualObjectURLRegistry {
	get [Symbol.toStringTag](): string {
		return 'ObjectURLRegistry';
	}

	readonly #origin: string;
	readonly #blobs = new Map<string, VirtualBlob>();
	#counter = 0;

	constructor(origin = 'null') {
		this.#origin = origin;
	}

	createObjectURL(blob: VirtualBlob): string {
		if (!(blob instanceof VirtualBlob)) {
			throw new TypeError(
				'Failed to execute createObjectURL: argument must be a VirtualBlob.',
			);
		}
		const c = ++this.#counter;
		const hi = Math.floor(c / 0x100000000);
		const lo = c >>> 0;
		const id = `00000000-0000-4000-8000-${HEX_LOWER_BYTE[(hi >>> 8) & 255]}${HEX_LOWER_BYTE[hi & 255]}${HEX_LOWER_BYTE[(lo >>> 24) & 255]}${HEX_LOWER_BYTE[(lo >>> 16) & 255]}${HEX_LOWER_BYTE[(lo >>> 8) & 255]}${HEX_LOWER_BYTE[lo & 255]}`;
		const url = `blob:${this.#origin}/${id}`;
		this.#blobs.set(url, blob);
		return url;
	}

	revokeObjectURL(url: string): void {
		this.#blobs.delete(String(url));
	}

	resolve(url: string): VirtualBlob | null {
		return this.#blobs.get(String(url)) ?? null;
	}

	clear(): void {
		this.#blobs.clear();
	}

	get size(): number {
		return this.#blobs.size;
	}
}

const HostURL = globalThis.URL;

const HEX_LOWER_BYTE: string[] = new Array(256);
for (let i = 0; i < 256; i++)
	HEX_LOWER_BYTE[i] =
		'0123456789abcdef'[i >>> 4]! + '0123456789abcdef'[i & 15]!;

export class VirtualURL {
	static #defaultObjectURLRegistry = new VirtualObjectURLRegistry('null');

	#url: URL;
	#searchParams: VirtualURLSearchParams | null = null;
	#syncing = false;

	constructor(
		url: string | VirtualURL | URL,
		base?: string | VirtualURL | URL,
	) {
		const urlStr = url instanceof VirtualURL ? url.href : String(url);
		const baseStr =
			base === undefined
				? undefined
				: base instanceof VirtualURL
					? base.href
					: String(base);
		this.#url =
			baseStr === undefined
				? new HostURL(urlStr)
				: new HostURL(urlStr, baseStr);
	}

	static canParse(
		url: string | VirtualURL | URL,
		base?: string | VirtualURL | URL,
	): boolean {
		const urlStr = url instanceof VirtualURL ? url.href : String(url);
		const baseStr =
			base === undefined
				? undefined
				: base instanceof VirtualURL
					? base.href
					: String(base);
		if (typeof HostURL.canParse === 'function') {
			return baseStr === undefined
				? HostURL.canParse(urlStr)
				: HostURL.canParse(urlStr, baseStr);
		}
		try {
			if (baseStr === undefined) new HostURL(urlStr);
			else new HostURL(urlStr, baseStr);
			return true;
		} catch {
			return false;
		}
	}

	static parse(
		url: string | VirtualURL | URL,
		base?: string | VirtualURL | URL,
	): VirtualURL | null {
		const urlStr = url instanceof VirtualURL ? url.href : String(url);
		const baseStr =
			base === undefined
				? undefined
				: base instanceof VirtualURL
					? base.href
					: String(base);
		if (typeof HostURL.canParse === 'function') {
			const ok =
				baseStr === undefined
					? HostURL.canParse(urlStr)
					: HostURL.canParse(urlStr, baseStr);
			if (!ok) return null;
			return baseStr === undefined
				? new VirtualURL(urlStr)
				: new VirtualURL(urlStr, baseStr);
		}
		try {
			return baseStr === undefined
				? new VirtualURL(urlStr)
				: new VirtualURL(urlStr, baseStr);
		} catch {
			return null;
		}
	}

	static createObjectURL(blob: VirtualBlob): string {
		return VirtualURL.#defaultObjectURLRegistry.createObjectURL(blob);
	}

	static revokeObjectURL(url: string): void {
		VirtualURL.#defaultObjectURLRegistry.revokeObjectURL(url);
	}

	static resolveObjectURL(url: string): VirtualBlob | null {
		return VirtualURL.#defaultObjectURLRegistry.resolve(url);
	}

	get href(): string {
		return this.#url.href;
	}
	set href(value: string) {
		this.#url.href = String(value);
		if (this.#searchParams) {
			this.#syncing = true;
			this.#searchParams._resetFromQuery(this.#url.search);
			this.#syncing = false;
		}
	}

	get origin(): string {
		return this.#url.origin;
	}

	get protocol(): string {
		return this.#url.protocol;
	}
	set protocol(value: string) {
		this.#url.protocol = String(value);
	}

	get username(): string {
		return this.#url.username;
	}
	set username(value: string) {
		this.#url.username = String(value);
	}

	get password(): string {
		return this.#url.password;
	}
	set password(value: string) {
		this.#url.password = String(value);
	}

	get host(): string {
		return this.#url.host;
	}
	set host(value: string) {
		this.#url.host = String(value);
	}

	get hostname(): string {
		return this.#url.hostname;
	}
	set hostname(value: string) {
		this.#url.hostname = String(value);
	}

	get port(): string {
		return this.#url.port;
	}
	set port(value: string) {
		this.#url.port = String(value);
	}

	get pathname(): string {
		return this.#url.pathname;
	}
	set pathname(value: string) {
		this.#url.pathname = String(value);
	}

	get search(): string {
		return this.#url.search;
	}
	set search(value: string) {
		this.#url.search = String(value);
		if (this.#searchParams) {
			this.#syncing = true;
			this.#searchParams._resetFromQuery(this.#url.search);
			this.#syncing = false;
		}
	}

	get searchParams(): VirtualURLSearchParams {
		if (!this.#searchParams) {
			const sp = new VirtualURLSearchParams(this.#url.search);
			sp._bind(() => {
				if (this.#syncing) return;
				this.#syncing = true;
				const serialized = sp.toString();
				this.#url.search = serialized ? `?${serialized}` : '';
				this.#syncing = false;
			});
			this.#searchParams = sp;
		}
		return this.#searchParams;
	}

	get hash(): string {
		return this.#url.hash;
	}
	set hash(value: string) {
		this.#url.hash = String(value);
	}

	toString(): string {
		return this.#url.href;
	}

	toJSON(): string {
		return this.#url.href;
	}

	get [Symbol.toStringTag](): string {
		return 'URL';
	}
}

/** Creates a realm-scoped VirtualURL constructor with its own object URL registry. */
export function createVirtualURLClass(origin = 'null'): {
	URL: typeof VirtualURL;
	registry: VirtualObjectURLRegistry;
} {
	const registry = new VirtualObjectURLRegistry(origin);
	class ScopedVirtualURL extends VirtualURL {
		static override createObjectURL(blob: VirtualBlob): string {
			return registry.createObjectURL(blob);
		}
		static override revokeObjectURL(url: string): void {
			registry.revokeObjectURL(url);
		}
		static override resolveObjectURL(url: string): VirtualBlob | null {
			return registry.resolve(url);
		}
	}
	return { URL: ScopedVirtualURL, registry };
}

// ---------------------------------------------------------------------------
// 5. VirtualBlob and VirtualFile
// ---------------------------------------------------------------------------

export type VirtualBlobPart =
	string | ArrayBuffer | ArrayBufferView | VirtualBlob;

export interface VirtualBlobPropertyBag {
	type?: string;
	endings?: 'transparent' | 'native';
}

export class VirtualBlob {
	readonly #bytes: Uint8Array;
	readonly #type: string;

	constructor(
		blobParts: Iterable<VirtualBlobPart> = [],
		options: VirtualBlobPropertyBag | null = {},
	) {
		const opts = options ?? {};
		const rawEndings = opts.endings;
		const endings =
			rawEndings !== undefined ? String(rawEndings) : 'transparent';
		if (endings !== 'transparent' && endings !== 'native') {
			throw new TypeError(
				`Invalid endings value '${endings}'. Must be 'transparent' or 'native'.`,
			);
		}

		const chunks: Uint8Array[] = [];
		for (const part of blobParts) {
			if (part instanceof VirtualBlob) {
				chunks.push(part.#bytes);
			} else if (part instanceof ArrayBuffer || ArrayBuffer.isView(part)) {
				chunks.push(toUint8ArrayCopy(part));
			} else {
				let str = String(part);
				if (endings === 'native') {
					let cr = str.indexOf('\r');
					if (cr !== -1) {
						const sLen = str.length;
						let out = '';
						let last = 0;
						while (cr !== -1) {
							out += str.slice(last, cr) + '\n';
							last =
								cr + 1 < sLen && str.charCodeAt(cr + 1) === 10
									? cr + 2
									: cr + 1;
							cr = str.indexOf('\r', last);
						}
						str = out + str.slice(last);
					}
				}
				chunks.push(encodeUtf8(str));
			}
		}

		this.#bytes = chunks.length === 1 ? chunks[0] : concatUint8Arrays(chunks);
		const rawType = opts.type;
		this.#type = rawType !== undefined ? normalizeMimeType(rawType) : '';
	}

	/** @internal */
	_rawBytes(): Uint8Array {
		return this.#bytes;
	}

	get size(): number {
		return this.#bytes.byteLength;
	}

	get type(): string {
		return this.#type;
	}

	slice(
		start = 0,
		end = this.#bytes.byteLength,
		contentType = '',
	): VirtualBlob {
		const size = this.#bytes.byteLength;
		const rawStart = Number(start);
		const normStart = Number.isNaN(rawStart)
			? 0
			: Number.isFinite(rawStart)
				? Math.trunc(rawStart)
				: rawStart;
		const rawEnd = Number(end);
		const normEnd = Number.isNaN(rawEnd)
			? 0
			: Number.isFinite(rawEnd)
				? Math.trunc(rawEnd)
				: rawEnd;
		const relStart =
			normStart < 0 ? Math.max(size + normStart, 0) : Math.min(normStart, size);
		const relEnd =
			normEnd < 0 ? Math.max(size + normEnd, 0) : Math.min(normEnd, size);
		const span = Math.max(relEnd - relStart, 0);
		const sliced = this.#bytes.slice(relStart, relStart + span);
		return new VirtualBlob([sliced], { type: contentType });
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		const copy = new Uint8Array(this.#bytes.byteLength);
		copy.set(this.#bytes);
		return copy.buffer;
	}

	async bytes(): Promise<Uint8Array> {
		return new Uint8Array(this.#bytes);
	}

	async text(): Promise<string> {
		return (formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(
			this.#bytes,
		);
	}

	stream(): ReadableStream<Uint8Array> {
		return createByteStream(this.#bytes);
	}
	get [Symbol.toStringTag](): string {
		return 'Blob';
	}
}

export interface VirtualFilePropertyBag extends VirtualBlobPropertyBag {
	lastModified?: number;
	webkitRelativePath?: string;
}

export class VirtualFile extends VirtualBlob {
	override get [Symbol.toStringTag](): string {
		return 'File';
	}

	readonly name: string;
	readonly lastModified: number;
	readonly webkitRelativePath: string;

	constructor(
		fileBits: Iterable<VirtualBlobPart>,
		fileName: string,
		options: VirtualFilePropertyBag | null = {},
	) {
		const opts = options ?? {};
		super(fileBits, opts);
		this.name = String(fileName);
		const rawLastModified = opts.lastModified;
		if (rawLastModified !== undefined) {
			const raw = Number(rawLastModified);
			this.lastModified = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		} else {
			this.lastModified = Date.now();
		}
		const rawRelPath = opts.webkitRelativePath;
		this.webkitRelativePath =
			rawRelPath !== undefined ? String(rawRelPath) : '';
	}
}

// ---------------------------------------------------------------------------
// 6. VirtualHeaders
// ---------------------------------------------------------------------------

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_NAME_CACHE = new Map<string, string>();
const HEADER_NAME_CACHE_CAP = 256;

function normalizeHeaderName(name: string): string {
	const str = typeof name === 'string' ? name : String(name);
	const cached = HEADER_NAME_CACHE.get(str);
	if (cached !== undefined) return cached;
	if (!HEADER_NAME_RE.test(str)) {
		throw new TypeError(`Invalid header name: '${str}'`);
	}
	const lower = str.toLowerCase();
	if (str.length <= 128) {
		if (HEADER_NAME_CACHE.size >= HEADER_NAME_CACHE_CAP) {
			HEADER_NAME_CACHE.clear();
		}
		HEADER_NAME_CACHE.set(str, lower);
	}
	return lower;
}

// eslint-disable-next-line no-control-regex
const INVALID_HEADER_VAL_RE = /[\x00\r\n\u0100-\uffff]/;

function normalizeHeaderValue(value: string): string {
	const str = String(value);
	let start = 0;
	let end = str.length;
	while (start < end) {
		const c = str.charCodeAt(start);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0d && c !== 0x0a) break;
		start++;
	}
	while (end > start) {
		const c = str.charCodeAt(end - 1);
		if (c !== 0x20 && c !== 0x09 && c !== 0x0d && c !== 0x0a) break;
		end--;
	}
	const trimmed =
		start === 0 && end === str.length ? str : str.slice(start, end);
	if (INVALID_HEADER_VAL_RE.test(trimmed)) {
		throw new TypeError(`Invalid header value: '${str}'`);
	}
	return trimmed;
}

export type VirtualHeadersInit =
	| VirtualHeaders
	| Headers
	| Iterable<[string, string]>
	| Record<string, string>;

export class VirtualHeaders {
	readonly #map = new Map<string, string>();
	#setCookies: string[] = [];

	constructor(init?: VirtualHeadersInit) {
		if (init === undefined) return;
		if (init === null || typeof init !== 'object') {
			throw new TypeError(
				'Failed to construct Headers: The provided value is not a valid sequence or record.',
			);
		}
		if (init instanceof VirtualHeaders) {
			for (const [k, v] of init.#map) {
				this.#map.set(k, v);
			}
			if (init.#setCookies.length > 0) {
				this.#setCookies = init.#setCookies.slice();
			}
		} else if (Symbol.iterator in init) {
			for (const pair of init as Iterable<string[]>) {
				if (Array.isArray(pair)) {
					if (pair.length !== 2) {
						throw new TypeError(
							'Failed to construct Headers: Sequence initializer must contain [name, value] pairs.',
						);
					}
					this.append(pair[0], pair[1]);
				} else {
					const arr = Array.from(pair as Iterable<string>);
					if (arr.length !== 2) {
						throw new TypeError(
							'Failed to construct Headers: Sequence initializer must contain [name, value] pairs.',
						);
					}
					this.append(arr[0], arr[1]);
				}
			}
		} else {
			const rec = init as Record<string, string>;
			for (const key in rec) {
				if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
				this.append(key, rec[key]);
			}
		}
	}

	append(name: string, value: string): void {
		const key = normalizeHeaderName(name);
		const val = normalizeHeaderValue(value);
		if (key === 'set-cookie') {
			this.#setCookies.push(val);
			return;
		}
		const existing = this.#map.get(key);
		this.#map.set(key, existing === undefined ? val : `${existing}, ${val}`);
	}

	delete(name: string): void {
		const key = normalizeHeaderName(name);
		if (key === 'set-cookie') {
			this.#setCookies = [];
		} else {
			this.#map.delete(key);
		}
	}

	get(name: string): string | null {
		const key = normalizeHeaderName(name);
		if (key === 'set-cookie') {
			const n = this.#setCookies.length;
			if (n === 0) return null;
			if (n === 1) return this.#setCookies[0];
			let out = this.#setCookies[0];
			for (let i = 1; i < n; i++) out += `, ${this.#setCookies[i]}`;
			return out;
		}
		const val = this.#map.get(key);
		return val === undefined ? null : val;
	}

	getSetCookie(): string[] {
		return this.#setCookies.slice();
	}

	has(name: string): boolean {
		const key = normalizeHeaderName(name);
		if (key === 'set-cookie') {
			return this.#setCookies.length > 0;
		}
		return this.#map.has(key);
	}

	set(name: string, value: string): void {
		const key = normalizeHeaderName(name);
		const val = normalizeHeaderValue(value);
		if (key === 'set-cookie') {
			this.#setCookies = [val];
		} else {
			this.#map.set(key, val);
		}
	}

	#sortedPairs(): Array<[string, string]> {
		const mapSize = this.#map.size;
		const scLen = this.#setCookies.length;
		const keysLen = scLen > 0 ? mapSize + 1 : mapSize;
		const keys: string[] = new Array(keysLen);
		let ki = 0;
		for (const k of this.#map.keys()) {
			keys[ki++] = k;
		}
		if (scLen > 0) {
			keys[ki] = 'set-cookie';
		}
		if (keysLen > 1) keys.sort();
		const pairs: Array<[string, string]> = new Array(mapSize + scLen);
		let pi = 0;
		for (let i = 0; i < keysLen; i++) {
			const key = keys[i];
			if (key === 'set-cookie') {
				for (let j = 0; j < scLen; j++) {
					pairs[pi++] = ['set-cookie', this.#setCookies[j]];
				}
			} else {
				pairs[pi++] = [key, this.#map.get(key)!];
			}
		}
		return pairs;
	}

	*entries(): IterableIterator<[string, string]> {
		for (const pair of this.#sortedPairs()) {
			yield pair;
		}
	}

	*keys(): IterableIterator<string> {
		for (const [k] of this.#sortedPairs()) {
			yield k;
		}
	}

	*values(): IterableIterator<string> {
		for (const [, v] of this.#sortedPairs()) {
			yield v;
		}
	}

	forEach(
		callback: (value: string, key: string, parent: VirtualHeaders) => void,
		thisArg?: unknown,
	): void {
		for (const [k, v] of this.#sortedPairs()) {
			callback.call(thisArg, v, k, this);
		}
	}

	declare [Symbol.iterator]: VirtualHeaders['entries'];

	get [Symbol.toStringTag](): string {
		return 'Headers';
	}
}

VirtualHeaders.prototype[Symbol.iterator] = VirtualHeaders.prototype.entries;

// ---------------------------------------------------------------------------
// 7. VirtualFormData
// ---------------------------------------------------------------------------

export type VirtualFormDataEntryValue = string | VirtualFile;

function normalizeFormDataValue(
	value: string | VirtualBlob,
	filename?: string,
): VirtualFormDataEntryValue {
	if (value instanceof VirtualFile) {
		if (filename !== undefined) {
			return new VirtualFile([value], String(filename), {
				type: value.type,
				lastModified: value.lastModified,
			});
		}
		return value;
	}
	if (value instanceof VirtualBlob) {
		return new VirtualFile(
			[value],
			filename !== undefined ? String(filename) : 'blob',
			{
				type: value.type,
			},
		);
	}
	if (filename !== undefined) {
		throw new TypeError(
			'Failed to execute FormData entry: filename argument is only allowed for Blob values.',
		);
	}
	return String(value);
}

export class VirtualFormData {
	#entries: Array<[string, VirtualFormDataEntryValue]> = [];

	append(name: string, value: string | VirtualBlob, filename?: string): void {
		this.#entries.push([String(name), normalizeFormDataValue(value, filename)]);
	}

	delete(name: string): void {
		const target = String(name);
		const entries = this.#entries;
		const n = entries.length;
		let write = 0;
		for (let i = 0; i < n; i++) {
			const entry = entries[i];
			if (entry[0] === target) continue;
			if (write !== i) entries[write] = entry;
			write++;
		}
		if (write !== n) entries.length = write;
	}

	get(name: string): VirtualFormDataEntryValue | null {
		const target = String(name);
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry[0] === target) return entry[1];
		}
		return null;
	}

	getAll(name: string): VirtualFormDataEntryValue[] {
		const target = String(name);
		const entries = this.#entries;
		const result: VirtualFormDataEntryValue[] = [];
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry[0] === target) result.push(entry[1]);
		}
		return result;
	}

	has(name: string): boolean {
		const target = String(name);
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			if (entries[i][0] === target) return true;
		}
		return false;
	}

	set(name: string, value: string | VirtualBlob, filename?: string): void {
		const target = String(name);
		const normalized = normalizeFormDataValue(value, filename);
		let replaced = false;
		const entries = this.#entries;
		const next: Array<[string, VirtualFormDataEntryValue]> = [];
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (entry[0] === target) {
				if (!replaced) {
					next.push([target, normalized]);
					replaced = true;
				}
			} else {
				next.push(entry);
			}
		}
		if (!replaced) {
			next.push([target, normalized]);
		}
		this.#entries = next;
	}

	*entries(): IterableIterator<[string, VirtualFormDataEntryValue]> {
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			yield [entry[0], entry[1]];
		}
	}

	*keys(): IterableIterator<string> {
		for (const entry of this.#entries) {
			yield entry[0];
		}
	}

	*values(): IterableIterator<VirtualFormDataEntryValue> {
		for (const entry of this.#entries) {
			yield entry[1];
		}
	}

	forEach(
		callback: (
			value: VirtualFormDataEntryValue,
			key: string,
			parent: VirtualFormData,
		) => void,
		thisArg?: unknown,
	): void {
		const entries = this.#entries;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			callback.call(thisArg, entry[1], entry[0], this);
		}
	}

	declare [Symbol.iterator]: () => IterableIterator<
		[string, VirtualFormDataEntryValue]
	>;

	get [Symbol.toStringTag](): string {
		return 'FormData';
	}
}

VirtualFormData.prototype[Symbol.iterator] = VirtualFormData.prototype.entries;

function escapeMultipartParam(value: string): string {
	const len = value.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c === 13 || c === 10 || c === 34) {
			if (i > start) out += value.slice(start, i);
			out += c === 13 ? '%0D' : c === 10 ? '%0A' : '%22';
			start = i + 1;
		}
	}
	return start === 0 ? value : start < len ? out + value.slice(start) : out;
}

function serializeFormData(formData: VirtualFormData): {
	bytes: Uint8Array;
	contentType: string;
} {
	const boundary = '----VirtualFormDataBoundary7MA4YWxkTrZu0gW';
	const chunks: Uint8Array[] = [];
	for (const [name, value] of formData.entries()) {
		if (value instanceof VirtualFile) {
			const header =
				`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${escapeMultipartParam(name)}"; filename="${escapeMultipartParam(value.name)}"\r\n` +
				`Content-Type: ${value.type || 'application/octet-stream'}\r\n\r\n`;
			chunks.push(encodeUtf8(header), value._rawBytes(), encodeUtf8('\r\n'));
		} else {
			const header =
				`--${boundary}\r\n` +
				`Content-Disposition: form-data; name="${escapeMultipartParam(name)}"\r\n\r\n`;
			chunks.push(encodeUtf8(header), encodeUtf8(value), encodeUtf8('\r\n'));
		}
	}
	chunks.push(encodeUtf8(`--${boundary}--\r\n`));
	return {
		bytes: concatUint8Arrays(chunks),
		contentType: `multipart/form-data; boundary=${boundary}`,
	};
}

const MP_NAME_RE = /;\s*name="([^"]*)"/i;
const MP_FILE_RE = /;\s*filename="([^"]*)"/i;

function parseMultipartFormData(
	bytes: Uint8Array,
	boundary: string,
): VirtualFormData {
	const decoder = (formUtf8Decoder ??= new VirtualTextDecoder('utf-8'));
	const raw = decoder.decode(bytes);
	const delimiter = `--${boundary}`;
	const delimLen = delimiter.length;
	const rawLen = raw.length;
	const form = new VirtualFormData();

	const firstDelim = raw.indexOf(delimiter);
	if (firstDelim === -1) return form;
	let pos = firstDelim + delimLen;
	while (pos <= rawLen) {
		const nextDelim = raw.indexOf(delimiter, pos);
		let pEnd = nextDelim === -1 ? rawLen : nextDelim;
		if (
			pEnd - pos >= 2 &&
			raw.charCodeAt(pos) === 45 &&
			raw.charCodeAt(pos + 1) === 45
		)
			break;
		let pStart = pos;
		if (
			pEnd - pStart >= 2 &&
			raw.charCodeAt(pStart) === 13 &&
			raw.charCodeAt(pStart + 1) === 10
		)
			pStart += 2;
		if (
			pEnd - pStart >= 2 &&
			raw.charCodeAt(pEnd - 2) === 13 &&
			raw.charCodeAt(pEnd - 1) === 10
		)
			pEnd -= 2;
		const sep = raw.indexOf('\r\n\r\n', pStart);
		if (sep !== -1 && sep < pEnd) {
			const headerBlock = raw.slice(pStart, sep);
			const bodyText = raw.slice(sep + 4, pEnd);

			let name: string | null = null;
			let filename: string | null = null;
			let partContentType = 'text/plain';
			let linePos = 0;
			const headerLen = headerBlock.length;
			while (linePos <= headerLen) {
				const nextCrLf = headerBlock.indexOf('\r\n', linePos);
				const lineEnd = nextCrLf === -1 ? headerLen : nextCrLf;
				const colon = headerBlock.indexOf(':', linePos);
				const validColon = colon !== -1 && colon < lineEnd;
				const curStart = linePos;
				linePos = nextCrLf === -1 ? headerLen + 1 : nextCrLf + 2;
				if (!validColon) continue;
				let ns = curStart;
				let ne = colon;
				while (
					ns < ne &&
					(headerBlock.charCodeAt(ns) === 32 ||
						headerBlock.charCodeAt(ns) === 9)
				)
					ns++;
				while (
					ne > ns &&
					(headerBlock.charCodeAt(ne - 1) === 32 ||
						headerBlock.charCodeAt(ne - 1) === 9)
				)
					ne--;
				const nameLen = ne - ns;
				if (nameLen === 19) {
					if (
						(headerBlock.charCodeAt(ns) | 32) !== 99 ||
						(headerBlock.charCodeAt(ns + 1) | 32) !== 111 ||
						(headerBlock.charCodeAt(ns + 2) | 32) !== 110 ||
						(headerBlock.charCodeAt(ns + 3) | 32) !== 116 ||
						(headerBlock.charCodeAt(ns + 4) | 32) !== 101 ||
						(headerBlock.charCodeAt(ns + 5) | 32) !== 110 ||
						(headerBlock.charCodeAt(ns + 6) | 32) !== 116 ||
						headerBlock.charCodeAt(ns + 7) !== 45 ||
						(headerBlock.charCodeAt(ns + 8) | 32) !== 100 ||
						(headerBlock.charCodeAt(ns + 9) | 32) !== 105 ||
						(headerBlock.charCodeAt(ns + 10) | 32) !== 115 ||
						(headerBlock.charCodeAt(ns + 11) | 32) !== 112 ||
						(headerBlock.charCodeAt(ns + 12) | 32) !== 111 ||
						(headerBlock.charCodeAt(ns + 13) | 32) !== 115 ||
						(headerBlock.charCodeAt(ns + 14) | 32) !== 105 ||
						(headerBlock.charCodeAt(ns + 15) | 32) !== 116 ||
						(headerBlock.charCodeAt(ns + 16) | 32) !== 105 ||
						(headerBlock.charCodeAt(ns + 17) | 32) !== 111 ||
						(headerBlock.charCodeAt(ns + 18) | 32) !== 110
					)
						continue;
					const hVal = headerBlock.slice(colon + 1, lineEnd).trim();
					const nameMatch = MP_NAME_RE.exec(hVal);
					if (nameMatch) name = nameMatch[1];
					const fileMatch = MP_FILE_RE.exec(hVal);
					if (fileMatch) filename = fileMatch[1];
				} else if (nameLen === 12) {
					if (
						(headerBlock.charCodeAt(ns) | 32) !== 99 ||
						(headerBlock.charCodeAt(ns + 1) | 32) !== 111 ||
						(headerBlock.charCodeAt(ns + 2) | 32) !== 110 ||
						(headerBlock.charCodeAt(ns + 3) | 32) !== 116 ||
						(headerBlock.charCodeAt(ns + 4) | 32) !== 101 ||
						(headerBlock.charCodeAt(ns + 5) | 32) !== 110 ||
						(headerBlock.charCodeAt(ns + 6) | 32) !== 116 ||
						headerBlock.charCodeAt(ns + 7) !== 45 ||
						(headerBlock.charCodeAt(ns + 8) | 32) !== 116 ||
						(headerBlock.charCodeAt(ns + 9) | 32) !== 121 ||
						(headerBlock.charCodeAt(ns + 10) | 32) !== 112 ||
						(headerBlock.charCodeAt(ns + 11) | 32) !== 101
					)
						continue;
					partContentType = headerBlock.slice(colon + 1, lineEnd).trim();
				} else {
					continue;
				}
			}
			if (name !== null) {
				if (filename !== null) {
					form.append(
						name,
						new VirtualFile([bodyText], filename, { type: partContentType }),
					);
				} else {
					form.append(name, bodyText);
				}
			}
		}
		if (nextDelim === -1) break;
		pos = nextDelim + delimLen;
	}
	return form;
}

// ---------------------------------------------------------------------------
// 8. VirtualRequest and VirtualResponse
// ---------------------------------------------------------------------------

export type VirtualBodyInit =
	| string
	| ArrayBuffer
	| ArrayBufferView
	| VirtualBlob
	| VirtualFormData
	| VirtualURLSearchParams
	| null;

function isStandardHttpMethod(method: string): boolean {
	return (
		method === 'DELETE' ||
		method === 'GET' ||
		method === 'HEAD' ||
		method === 'OPTIONS' ||
		method === 'POST' ||
		method === 'PUT'
	);
}

function normalizeHttpMethod(method: string): string {
	switch (method) {
		case 'GET':
		case 'POST':
		case 'HEAD':
		case 'PUT':
		case 'DELETE':
		case 'OPTIONS':
		case 'PATCH':
			return method;
		case 'get':
			return 'GET';
		case 'post':
			return 'POST';
		case 'head':
			return 'HEAD';
		case 'put':
			return 'PUT';
		case 'delete':
			return 'DELETE';
		case 'options':
			return 'OPTIONS';
	}
	const str = String(method);
	if (!HEADER_NAME_RE.test(str)) {
		throw new TypeError(`Invalid HTTP method: '${str}'`);
	}
	const upper = str.toUpperCase();
	return isStandardHttpMethod(upper) ? upper : str;
}

function extractBody(body: VirtualBodyInit | undefined): {
	bytes: Uint8Array | null;
	contentType: string | null;
} {
	if (body === undefined || body === null) {
		return { bytes: null, contentType: null };
	}
	if (typeof body === 'string') {
		return {
			bytes: encodeUtf8(body),
			contentType: 'text/plain;charset=UTF-8',
		};
	}
	if (
		body instanceof VirtualURLSearchParams ||
		(typeof URLSearchParams === 'function' && body instanceof URLSearchParams)
	) {
		return {
			bytes: encodeUtf8(body.toString()),
			contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
		};
	}
	if (body instanceof VirtualFormData) {
		return serializeFormData(body);
	}
	if (body instanceof VirtualBlob) {
		return {
			bytes: new Uint8Array(body._rawBytes()),
			contentType: body.type || null,
		};
	}
	if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
		return {
			bytes: toUint8ArrayCopy(body),
			contentType: null,
		};
	}
	return {
		bytes: encodeUtf8(String(body)),
		contentType: 'text/plain;charset=UTF-8',
	};
}

class VirtualBodyMixin {
	#bytes: Uint8Array | null;
	#bodyUsed = false;
	#stream: ReadableStream<Uint8Array> | null = null;
	readonly #getContentType: () => string;

	constructor(bytes: Uint8Array | null, getContentType: () => string) {
		this.#bytes = bytes;
		this.#getContentType = getContentType;
	}

	/** @internal */
	_rawBodyBytes(): Uint8Array | null {
		return this.#bytes;
	}

	get body(): ReadableStream<Uint8Array> | null {
		if (this.#bytes === null) return null;
		if (!this.#stream) {
			this.#stream = createByteStream(this.#bytes);
		}
		return this.#stream;
	}

	get bodyUsed(): boolean {
		return this.#bodyUsed;
	}

	#consume(): Uint8Array {
		if (this.#bodyUsed) {
			throw new TypeError('Body has already been consumed.');
		}
		if (this.#bytes !== null) {
			this.#bodyUsed = true;
			return this.#bytes;
		}
		return new Uint8Array(0);
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		const bytes = this.#consume();
		const copy = new Uint8Array(bytes.byteLength);
		copy.set(bytes);
		return copy.buffer;
	}

	async bytes(): Promise<Uint8Array> {
		const bytes = this.#consume();
		return new Uint8Array(bytes);
	}

	async text(): Promise<string> {
		const bytes = this.#consume();
		return (formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(bytes);
	}

	async json(): Promise<unknown> {
		const text = await this.text();
		return JSON.parse(text);
	}

	async blob(): Promise<VirtualBlob> {
		const bytes = this.#consume();
		return new VirtualBlob([bytes], { type: this.#getContentType() });
	}

	async formData(): Promise<VirtualFormData> {
		const bytes = this.#consume();
		const rawCt = this.#getContentType();
		const contentType = rawCt.toLowerCase();
		if (contentType.includes('application/x-www-form-urlencoded')) {
			const params = new VirtualURLSearchParams(
				(formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(bytes),
			);
			const form = new VirtualFormData();
			for (const [k, v] of params.entries()) {
				form.append(k, v);
			}
			return form;
		}
		if (contentType.includes('multipart/form-data')) {
			const boundaryMatch = MP_BOUNDARY_RE.exec(rawCt);
			if (boundaryMatch) {
				return parseMultipartFormData(
					bytes,
					boundaryMatch[1] || boundaryMatch[2],
				);
			}
		}
		throw new TypeError(
			`Could not parse content as FormData (Content-Type: '${rawCt}').`,
		);
	}
}

export interface VirtualRequestInit {
	method?: string;
	headers?: VirtualHeadersInit;
	body?: VirtualBodyInit;
	cache?: RequestCache;
	credentials?: RequestCredentials;
	destination?: RequestDestination;
	duplex?: 'half';
	integrity?: string;
	isHistoryNavigation?: boolean;
	keepalive?: boolean;
	mode?: RequestMode;
	redirect?: RequestRedirect;
	referrer?: string;
	referrerPolicy?: ReferrerPolicy;
	signal?: AbortSignal | null;
}

export class VirtualRequest extends VirtualBodyMixin {
	readonly url: string;
	readonly method: string;
	readonly headers: VirtualHeaders;
	readonly cache: RequestCache;
	readonly credentials: RequestCredentials;
	readonly destination: RequestDestination;
	readonly duplex: 'half';
	readonly integrity: string;
	readonly isHistoryNavigation: boolean;
	readonly keepalive: boolean;
	readonly mode: RequestMode;
	readonly redirect: RequestRedirect;
	readonly referrer: string;
	readonly referrerPolicy: ReferrerPolicy;
	readonly signal: AbortSignal | null;

	constructor(
		input: string | VirtualURL | URL | VirtualRequest,
		init: VirtualRequestInit | null = {},
	) {
		const opts = init ?? {};
		const baseReq = input instanceof VirtualRequest ? input : null;
		let url: string;
		if (baseReq) {
			url = baseReq.url;
		} else {
			const rawUrl = input instanceof VirtualURL ? input.href : String(input);
			if (!rawUrl || rawUrl.indexOf(':') === -1) {
				throw new TypeError(`Failed to parse URL from ${rawUrl}`);
			}
			let parsed: URL;
			try {
				parsed = new URL(rawUrl);
			} catch {
				throw new TypeError(`Failed to parse URL from ${rawUrl}`);
			}
			if (parsed.username !== '' || parsed.password !== '') {
				throw new TypeError(
					'Request cannot be constructed from a URL that includes credentials.',
				);
			}
			url = parsed.href;
		}

		const method = normalizeHttpMethod(opts.method ?? baseReq?.method ?? 'GET');
		const upperMethod =
			method === 'GET' ||
			method === 'POST' ||
			method === 'HEAD' ||
			method === 'PUT' ||
			method === 'DELETE'
				? method
				: method.toUpperCase();
		if (
			upperMethod === 'CONNECT' ||
			upperMethod === 'TRACE' ||
			upperMethod === 'TRACK'
		) {
			throw new TypeError(`'${method}' HTTP method is unsupported.`);
		}
		const headersInit = opts.headers;
		const headers = new VirtualHeaders(
			headersInit !== undefined
				? headersInit
				: baseReq
					? baseReq.headers
					: undefined,
		);

		let rawBytes: Uint8Array | null = null;
		let defaultContentType: string | null = null;
		const bodyInit = opts.body;
		if (bodyInit !== undefined) {
			const extracted = extractBody(bodyInit);
			rawBytes = extracted.bytes;
			defaultContentType = extracted.contentType;
		} else if (baseReq) {
			const prev = baseReq._rawBodyBytes();
			rawBytes = prev ? new Uint8Array(prev) : null;
		}

		if (rawBytes !== null && (method === 'GET' || method === 'HEAD')) {
			throw new TypeError('Request with GET/HEAD method cannot have body.');
		}
		if (defaultContentType && !headers.has('content-type')) {
			headers.set('content-type', defaultContentType);
		}

		super(rawBytes, () => headers.get('content-type') ?? '');

		this.url = url;
		this.method = method;
		this.headers = headers;
		this.cache = opts.cache ?? baseReq?.cache ?? 'default';
		this.credentials =
			opts.credentials ?? baseReq?.credentials ?? 'same-origin';
		this.destination = opts.destination ?? baseReq?.destination ?? '';
		this.duplex = opts.duplex ?? baseReq?.duplex ?? 'half';
		this.integrity = String(opts.integrity ?? baseReq?.integrity ?? '');
		this.isHistoryNavigation = Boolean(
			opts.isHistoryNavigation ?? baseReq?.isHistoryNavigation ?? false,
		);
		this.keepalive = Boolean(opts.keepalive ?? baseReq?.keepalive ?? false);
		this.mode = opts.mode ?? baseReq?.mode ?? 'cors';
		this.redirect = opts.redirect ?? baseReq?.redirect ?? 'follow';
		this.referrer = String(
			opts.referrer ?? baseReq?.referrer ?? 'about:client',
		);
		this.referrerPolicy = opts.referrerPolicy ?? baseReq?.referrerPolicy ?? '';
		const signal = opts.signal;
		this.signal = signal !== undefined ? signal : (baseReq?.signal ?? null);
	}

	clone(): VirtualRequest {
		if (this.bodyUsed) {
			throw new TypeError('Request body is already used.');
		}
		return new VirtualRequest(this);
	}

	get [Symbol.toStringTag](): string {
		return 'Request';
	}
}

export interface VirtualResponseInit {
	status?: number;
	statusText?: string;
	headers?: VirtualHeadersInit;
	url?: string;
	redirected?: boolean;
	type?: ResponseType;
}

function isNullBodyStatus(status: number): boolean {
	return status === 101 || status === 204 || status === 205 || status === 304;
}
function isRedirectStatus(status: number): boolean {
	return (
		status === 301 ||
		status === 302 ||
		status === 303 ||
		status === 307 ||
		status === 308
	);
}

export class VirtualResponse extends VirtualBodyMixin {
	readonly url: string;
	readonly type: ResponseType;
	readonly status: number;
	readonly statusText: string;
	readonly ok: boolean;
	readonly redirected: boolean;
	readonly headers: VirtualHeaders;

	constructor(body?: VirtualBodyInit, init: VirtualResponseInit | null = {}) {
		const opts = init ?? {};
		const rawType = opts.type;
		const isErrorResponse = rawType === 'error';
		const status = isErrorResponse ? 0 : Number(opts.status ?? 200);
		if (
			!isErrorResponse &&
			(!Number.isInteger(status) || status < 200 || status > 599)
		) {
			throw new RangeError(
				`The status provided (${status}) is outside the range [200, 599].`,
			);
		}

		const extracted = extractBody(body);
		if (extracted.bytes !== null && isNullBodyStatus(status)) {
			throw new TypeError(
				`Response with null body status (${status}) cannot have body.`,
			);
		}

		const headers = new VirtualHeaders(opts.headers);
		if (extracted.contentType && !headers.has('content-type')) {
			headers.set('content-type', extracted.contentType);
		}

		super(extracted.bytes, () => headers.get('content-type') ?? '');

		this.url = String(opts.url ?? '');
		this.type = rawType ?? 'default';
		this.status = status;
		this.statusText = String(opts.statusText ?? '');
		this.ok = status >= 200 && status <= 299;
		this.redirected = Boolean(opts.redirected);
		this.headers = headers;
	}

	clone(): VirtualResponse {
		if (this.bodyUsed) {
			throw new TypeError('Response body is already used.');
		}
		const raw = this._rawBodyBytes();
		return new VirtualResponse(raw ? new Uint8Array(raw) : null, {
			status: this.status,
			statusText: this.statusText,
			headers: new VirtualHeaders(this.headers),
			url: this.url,
			redirected: this.redirected,
			type: this.type,
		});
	}

	static error(): VirtualResponse {
		return new VirtualResponse(null, {
			type: 'error',
			status: 0,
			statusText: '',
		});
	}

	static redirect(
		url: string | VirtualURL | URL,
		status = 302,
	): VirtualResponse {
		const rawStatus = Number(status);
		const code = Number.isFinite(rawStatus) ? Math.trunc(rawStatus) : NaN;
		if (!isRedirectStatus(code)) {
			throw new RangeError(`Invalid redirect status code: ${code}`);
		}
		const target = url instanceof VirtualURL ? url.href : String(url);
		return new VirtualResponse(null, {
			status: code,
			headers: { location: target },
		});
	}

	static json(
		data: unknown,
		init: VirtualResponseInit | null = {},
	): VirtualResponse {
		const opts = init ?? {};
		const serialized = JSON.stringify(data);
		if (serialized === undefined) {
			throw new TypeError('Value is not JSON serializable.');
		}
		const { headers: rawHeaders, ...rest } = opts;
		const headers = new VirtualHeaders(rawHeaders);
		if (!headers.has('content-type')) {
			headers.set('content-type', 'application/json');
		}
		return new VirtualResponse(serialized, {
			...rest,
			headers,
		});
	}

	get [Symbol.toStringTag](): string {
		return 'Response';
	}
}

// ---------------------------------------------------------------------------
// 9. VirtualXMLHttpRequest
// ---------------------------------------------------------------------------

export type VirtualXHRResponseType =
	'' | 'arraybuffer' | 'blob' | 'document' | 'json' | 'text';

export type VirtualXHRTransport = (
	request: VirtualRequest,
) => Promise<VirtualResponse> | VirtualResponse;

export interface VirtualXMLHttpRequestOptions {
	transport?: VirtualXHRTransport;
	baseURL?: string;
}

class VirtualEventEmitter {
	readonly #listeners = new Map<string, Set<VirtualEventListener>>();
	readonly #onceListeners = new Map<string, Set<VirtualEventListener>>();

	addEventListener(
		type: string,
		listener: VirtualEventListener | null,
		options?: boolean | { once?: boolean; signal?: AbortSignal },
	): void {
		if (!listener) return;
		const opts = options && typeof options === 'object' ? options : undefined;
		const signal = opts?.signal;
		if (signal?.aborted) return;
		let set = this.#listeners.get(type);
		if (!set) {
			set = new Set();
			this.#listeners.set(type, set);
		}
		set.add(listener);
		if (opts?.once) {
			let onceSet = this.#onceListeners.get(type);
			if (!onceSet) {
				onceSet = new Set();
				this.#onceListeners.set(type, onceSet);
			}
			onceSet.add(listener);
		}
		if (signal) {
			signal.addEventListener(
				'abort',
				() => {
					this.removeEventListener(type, listener);
				},
				{ once: true },
			);
		}
	}

	removeEventListener(
		type: string,
		listener: VirtualEventListener | null,
	): void {
		if (!listener) return;
		this.#listeners.get(type)?.delete(listener);
		this.#onceListeners.get(type)?.delete(listener);
	}

	dispatchEvent(event: VirtualEventLike): boolean {
		event.target = event.target ?? this;
		event.currentTarget = this;
		const propHandler = (this as unknown as Record<string, unknown>)[
			`on${event.type}`
		];
		if (typeof propHandler === 'function') {
			propHandler.call(this, event);
		}
		const set = this.#listeners.get(event.type);
		const onceSet = this.#onceListeners.get(event.type);
		if (set) {
			for (const listener of [...set]) {
				if (onceSet?.delete(listener)) {
					set.delete(listener);
				}
				if (typeof listener === 'function') {
					listener.call(this, event);
				} else {
					listener.handleEvent(event);
				}
			}
		}
		return true;
	}
}

export class VirtualXMLHttpRequestUpload extends VirtualEventEmitter {
	get [Symbol.toStringTag](): string {
		return 'XMLHttpRequestUpload';
	}

	onloadstart: ((event: VirtualEventLike) => void) | null = null;
	onprogress: ((event: VirtualEventLike) => void) | null = null;
	onabort: ((event: VirtualEventLike) => void) | null = null;
	onerror: ((event: VirtualEventLike) => void) | null = null;
	onload: ((event: VirtualEventLike) => void) | null = null;
	ontimeout: ((event: VirtualEventLike) => void) | null = null;
	onloadend: ((event: VirtualEventLike) => void) | null = null;
}

function isForbiddenXhrMethod(m: string): boolean {
	return m === 'CONNECT' || m === 'TRACE' || m === 'TRACK';
}

function isForbiddenXhrRequestHeader(name: string): boolean {
	if (name.length < 2) return false;
	if (
		name === 'Content-Type' ||
		name === 'content-type' ||
		name === 'Accept' ||
		name === 'accept' ||
		name === 'Authorization' ||
		name === 'authorization'
	) {
		return false;
	}
	const first = name.charCodeAt(0) | 32;
	switch (first) {
		case 97: // a: accept-charset, accept-encoding, access-control-request-*
		case 99: // c: connection, content-length, cookie, cookie2
		case 100: // d: date, dnt
		case 101: // e: expect
		case 104: // h: host
		case 107: // k: keep-alive
		case 111: // o: origin
		case 112: // p: proxy-*
		case 114: // r: referer
		case 115: // s: sec-*, set-cookie
		case 116: // t: te, trailer, transfer-encoding
		case 117: // u: upgrade
		case 118: // v: via
			break;
		default:
			return false;
	}
	if (
		first === 112 &&
		name.length >= 6 &&
		(name.charCodeAt(1) | 32) === 114 &&
		(name.charCodeAt(2) | 32) === 111 &&
		(name.charCodeAt(3) | 32) === 120 &&
		(name.charCodeAt(4) | 32) === 121 &&
		name.charCodeAt(5) === 45
	) {
		return true;
	}
	if (
		first === 115 &&
		name.length >= 4 &&
		(name.charCodeAt(1) | 32) === 101 &&
		(name.charCodeAt(2) | 32) === 99 &&
		name.charCodeAt(3) === 45
	) {
		return true;
	}
	const lower = name.toLowerCase();
	switch (lower) {
		case 'accept-charset':
		case 'accept-encoding':
		case 'access-control-request-headers':
		case 'access-control-request-method':
		case 'connection':
		case 'content-length':
		case 'cookie':
		case 'cookie2':
		case 'date':
		case 'dnt':
		case 'expect':
		case 'host':
		case 'keep-alive':
		case 'origin':
		case 'referer':
		case 'set-cookie':
		case 'te':
		case 'trailer':
		case 'transfer-encoding':
		case 'upgrade':
		case 'via':
			return true;
		default:
			return false;
	}
}

function isValidXhrResponseType(v: string): v is VirtualXHRResponseType {
	return (
		v === '' ||
		v === 'arraybuffer' ||
		v === 'blob' ||
		v === 'document' ||
		v === 'json' ||
		v === 'text'
	);
}

export class VirtualXMLHttpRequest extends VirtualEventEmitter {
	get [Symbol.toStringTag](): string {
		return 'XMLHttpRequest';
	}

	static readonly UNSENT = 0;
	static readonly OPENED = 1;
	static readonly HEADERS_RECEIVED = 2;
	static readonly LOADING = 3;
	static readonly DONE = 4;

	readonly UNSENT = 0;
	readonly OPENED = 1;
	readonly HEADERS_RECEIVED = 2;
	readonly LOADING = 3;
	readonly DONE = 4;

	readonly upload = new VirtualXMLHttpRequestUpload();

	onreadystatechange: ((event: VirtualEventLike) => void) | null = null;
	onloadstart: ((event: VirtualEventLike) => void) | null = null;
	onprogress: ((event: VirtualEventLike) => void) | null = null;
	onabort: ((event: VirtualEventLike) => void) | null = null;
	onerror: ((event: VirtualEventLike) => void) | null = null;
	onload: ((event: VirtualEventLike) => void) | null = null;
	ontimeout: ((event: VirtualEventLike) => void) | null = null;
	onloadend: ((event: VirtualEventLike) => void) | null = null;

	#timeout = 0;
	#withCredentials = false;
	#async = true;

	#transport: VirtualXHRTransport | null;
	#baseURL: string | undefined;
	#readyState = 0;
	#status = 0;
	#statusText = '';
	#responseURL = '';
	#responseType: VirtualXHRResponseType = '';
	#responseHeaders = new VirtualHeaders();
	#responseBytes: Uint8Array | null = null;
	#responseTextCache: string | null = null;
	#responseCache: unknown = null;
	#responseParsed = false;
	#method = '';
	#url = '';
	#requestHeaders = new VirtualHeaders();
	#overrideMime: string | null = null;
	#sendFlag = false;
	#aborted = false;
	#timedOut = false;
	#timeoutId: ReturnType<typeof setTimeout> | null = null;

	constructor(options: VirtualXMLHttpRequestOptions | null = {}) {
		super();
		const opts = options ?? {};
		this.#transport = opts.transport ?? null;
		this.#baseURL = opts.baseURL;
	}

	get readyState(): number {
		return this.#readyState;
	}

	get status(): number {
		return this.#status;
	}

	get statusText(): string {
		return this.#statusText;
	}

	get responseURL(): string {
		return this.#responseURL;
	}

	get timeout(): number {
		return this.#timeout;
	}
	set timeout(value: number) {
		if (!this.#async) {
			throw new VirtualDOMException(
				'Timeouts cannot be set for synchronous requests made from a document.',
				'InvalidAccessError',
			);
		}
		const n = Number(value);
		this.#timeout = Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
	}

	get withCredentials(): boolean {
		return this.#withCredentials;
	}
	set withCredentials(value: boolean) {
		if (this.#readyState !== 0 && this.#readyState !== 1) {
			throw new VirtualDOMException(
				'The object state must be UNSENT or OPENED to set withCredentials.',
				'InvalidStateError',
			);
		}
		if (this.#sendFlag) {
			throw new VirtualDOMException(
				'The send() method has already been called.',
				'InvalidStateError',
			);
		}
		if (!this.#async) {
			throw new VirtualDOMException(
				'withCredentials cannot be set for synchronous requests made from a document.',
				'InvalidAccessError',
			);
		}
		this.#withCredentials = Boolean(value);
	}

	get responseType(): VirtualXHRResponseType {
		return this.#responseType;
	}
	set responseType(value: VirtualXHRResponseType) {
		if (this.#readyState === 3 || this.#readyState === 4) {
			throw new VirtualDOMException(
				'Cannot set responseType while loading or done.',
				'InvalidStateError',
			);
		}
		if (!this.#async) {
			throw new VirtualDOMException(
				'responseType cannot be changed for synchronous XMLHttpRequests made from a document.',
				'InvalidAccessError',
			);
		}
		const next = String(value);
		if (isValidXhrResponseType(next)) {
			this.#responseType = next as VirtualXHRResponseType;
		}
	}

	get responseText(): string {
		if (this.#responseType !== '' && this.#responseType !== 'text') {
			throw new VirtualDOMException(
				`Failed to read responseText when responseType is '${this.#responseType}'.`,
				'InvalidStateError',
			);
		}
		if (this.#readyState !== 3 && this.#readyState !== 4) {
			return '';
		}
		if (this.#responseTextCache === null) {
			this.#responseTextCache = this.#responseBytes
				? (formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(
						this.#responseBytes,
					)
				: '';
		}
		return this.#responseTextCache;
	}

	get responseXML(): null {
		if (this.#responseType !== '' && this.#responseType !== 'document') {
			throw new VirtualDOMException(
				`Failed to read responseXML when responseType is '${this.#responseType}'.`,
				'InvalidStateError',
			);
		}
		return null;
	}

	get response(): unknown {
		if (this.#responseType === '' || this.#responseType === 'text') {
			return this.responseText;
		}
		if (this.#readyState !== 4) {
			return null;
		}
		if (this.#responseParsed) {
			return this.#responseCache;
		}
		this.#responseParsed = true;
		const bytes = this.#responseBytes ?? new Uint8Array(0);
		switch (this.#responseType) {
			case 'arraybuffer': {
				const copy = new Uint8Array(bytes.byteLength);
				copy.set(bytes);
				this.#responseCache = copy.buffer;
				break;
			}
			case 'blob': {
				const mime =
					this.#overrideMime ?? this.#responseHeaders.get('content-type') ?? '';
				this.#responseCache = new VirtualBlob([bytes], { type: mime });
				break;
			}
			case 'json': {
				try {
					this.#responseCache = JSON.parse(
						(formUtf8Decoder ??= new VirtualTextDecoder('utf-8')).decode(bytes),
					);
				} catch {
					this.#responseCache = null;
				}
				break;
			}
			case 'document':
				this.#responseCache = null;
				break;
		}
		return this.#responseCache;
	}

	open(
		method: string,
		url: string | VirtualURL | URL,
		async = true,
		user?: string | null,
		password?: string | null,
	): void {
		let normalized: string;
		switch (method) {
			case 'GET':
			case 'POST':
			case 'HEAD':
			case 'PUT':
			case 'DELETE':
			case 'OPTIONS':
			case 'PATCH':
				normalized = method;
				break;
			case 'get':
				normalized = 'GET';
				break;
			case 'post':
				normalized = 'POST';
				break;
			case 'head':
				normalized = 'HEAD';
				break;
			case 'put':
				normalized = 'PUT';
				break;
			case 'delete':
				normalized = 'DELETE';
				break;
			case 'options':
				normalized = 'OPTIONS';
				break;
			default: {
				const methodStr = String(method);
				if (!HEADER_NAME_RE.test(methodStr)) {
					throw new VirtualDOMException(
						`Failed to execute 'open' on 'XMLHttpRequest': '${methodStr}' is not a valid HTTP method.`,
						'SyntaxError',
					);
				}
				const upper = methodStr.toUpperCase();
				normalized = isStandardHttpMethod(upper) ? upper : methodStr;
				if (isForbiddenXhrMethod(upper)) {
					throw new VirtualDOMException(
						`Failed to execute 'open' on 'XMLHttpRequest': '${normalized}' HTTP method is unsupported.`,
						'SecurityError',
					);
				}
				break;
			}
		}
		this.#clearTimer();
		this.#method = normalized;
		this.#async = Boolean(async);
		const resolved = this.#baseURL
			? new VirtualURL(url, this.#baseURL).href
			: url instanceof VirtualURL
				? url.href
				: String(url);
		this.#url = resolved;
		this.#requestHeaders = new VirtualHeaders();
		if (user !== undefined && user !== null) {
			const creds = `${user}:${password ?? ''}`;
			this.#requestHeaders.set('authorization', `Basic ${virtualBtoa(creds)}`);
		}
		this.#sendFlag = false;
		this.#aborted = false;
		this.#timedOut = false;
		this.#resetResponse();
		this.#setReadyState(1);
	}

	setRequestHeader(name: string, value: string): void {
		if (this.#readyState !== 1 || this.#sendFlag) {
			throw new VirtualDOMException(
				'The object state must be OPENED before send() to set request headers.',
				'InvalidStateError',
			);
		}
		const nameStr = String(name);
		if (!HEADER_NAME_RE.test(nameStr)) {
			throw new VirtualDOMException(
				`Failed to execute 'setRequestHeader' on 'XMLHttpRequest': '${nameStr}' is not a valid HTTP header field name.`,
				'SyntaxError',
			);
		}
		const valueStr = String(value);
		for (let i = 0; i < valueStr.length; i++) {
			if (valueStr.charCodeAt(i) > 0xff) {
				throw new TypeError(
					`Failed to execute 'setRequestHeader' on 'XMLHttpRequest': Value is not a valid ByteString.`,
				);
			}
		}
		if (/[\0\r\n]/.test(valueStr)) {
			throw new VirtualDOMException(
				`Failed to execute 'setRequestHeader' on 'XMLHttpRequest': '${valueStr}' is not a valid HTTP header field value.`,
				'SyntaxError',
			);
		}
		if (isForbiddenXhrRequestHeader(nameStr)) return;
		this.#requestHeaders.append(nameStr, valueStr);
	}

	overrideMimeType(mime: string): void {
		if (this.#readyState === 3 || this.#readyState === 4) {
			throw new VirtualDOMException(
				'Cannot override MIME type when state is LOADING or DONE.',
				'InvalidStateError',
			);
		}
		this.#overrideMime = String(mime);
	}

	getResponseHeader(name: string): string | null {
		if (this.#readyState < 2) return null;
		const strName = typeof name === 'string' ? name : String(name);
		const len = strName.length;
		if (
			(len === 10 || len === 11) &&
			(strName.charCodeAt(0) | 32) === 115 &&
			(strName.charCodeAt(1) | 32) === 101 &&
			(strName.charCodeAt(2) | 32) === 116 &&
			strName.charCodeAt(3) === 45 &&
			(strName.charCodeAt(4) | 32) === 99 &&
			(strName.charCodeAt(5) | 32) === 111 &&
			(strName.charCodeAt(6) | 32) === 111 &&
			(strName.charCodeAt(7) | 32) === 107 &&
			(strName.charCodeAt(8) | 32) === 105 &&
			(strName.charCodeAt(9) | 32) === 101 &&
			(len === 10 || strName.charCodeAt(10) === 50)
		) {
			return null;
		}
		try {
			return this.#responseHeaders.get(name);
		} catch {
			return null;
		}
	}

	getAllResponseHeaders(): string {
		if (this.#readyState < 2) return '';
		let out = '';
		for (const [k, v] of this.#responseHeaders.entries()) {
			if (k === 'set-cookie' || k === 'set-cookie2') continue;
			out += `${k}: ${v}\r\n`;
		}
		return out;
	}

	send(body?: VirtualBodyInit): void {
		if (this.#readyState !== 1 || this.#sendFlag) {
			throw new VirtualDOMException(
				'XMLHttpRequest must be OPENED and not already sent.',
				'InvalidStateError',
			);
		}
		this.#sendFlag = true;
		this.#aborted = false;
		this.#timedOut = false;
		this.#resetResponse();

		const requestBody =
			this.#method === 'GET' || this.#method === 'HEAD' ? null : (body ?? null);
		const request = new VirtualRequest(this.#url, {
			method: this.#method,
			headers: this.#requestHeaders,
			body: requestBody,
			credentials: this.withCredentials ? 'include' : 'same-origin',
		});

		this.#fire('loadstart', 0, 0);

		if (!this.#transport) {
			queueMicrotask(() => {
				if (this.#aborted || this.#timedOut) return;
				this.#failWith('error');
			});
			return;
		}

		const rawTimeout = Number(this.timeout);
		if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
			const delay = Math.min(rawTimeout, 0x7fffffff);
			this.#timeoutId = setTimeout(() => {
				if (this.#readyState === 4 || this.#aborted) return;
				this.#timedOut = true;
				this.#failWith('timeout');
			}, delay);
		}

		const transport = this.#transport;
		Promise.resolve()
			.then(() => transport(request))
			.then(async (res) => {
				if (this.#aborted || this.#timedOut) return;
				if (res.type === 'error') {
					this.#failWith('error');
					return;
				}
				this.#status = res.status;
				this.#statusText = res.statusText;
				this.#responseURL = res.url || this.#url;
				this.#responseHeaders = new VirtualHeaders(res.headers);
				this.#setReadyState(2);

				if (this.#aborted || this.#timedOut) return;
				const bytes = await res.bytes();
				if (this.#aborted || this.#timedOut) return;

				this.#responseBytes = bytes;
				this.#setReadyState(3);
				this.#fire('progress', bytes.byteLength, bytes.byteLength);

				if (this.#aborted || this.#timedOut) return;
				this.#clearTimer();
				this.#setReadyState(4);
				this.#fire('load', bytes.byteLength, bytes.byteLength);
				this.#fire('loadend', bytes.byteLength, bytes.byteLength);
			})
			.catch(() => {
				if (this.#aborted || this.#timedOut) return;
				this.#failWith('error');
			});
	}

	abort(): void {
		this.#clearTimer();
		const wasActive =
			this.#sendFlag && this.#readyState >= 1 && this.#readyState < 4;
		this.#aborted = true;
		this.#sendFlag = false;
		this.#resetResponse();
		if (wasActive) {
			this.#setReadyState(4);
			this.#fire('abort', 0, 0);
			this.#fire('loadend', 0, 0);
		}
		this.#readyState = 0;
	}

	#resetResponse(): void {
		this.#status = 0;
		this.#statusText = '';
		this.#responseURL = '';
		this.#responseHeaders = new VirtualHeaders();
		this.#responseBytes = null;
		this.#responseTextCache = null;
		this.#responseCache = null;
		this.#responseParsed = false;
	}

	#clearTimer(): void {
		if (this.#timeoutId !== null) {
			clearTimeout(this.#timeoutId);
			this.#timeoutId = null;
		}
	}

	#failWith(eventType: 'error' | 'timeout'): void {
		this.#clearTimer();
		this.#sendFlag = false;
		this.#resetResponse();
		this.#setReadyState(4);
		this.#fire(eventType, 0, 0);
		this.#fire('loadend', 0, 0);
	}

	#setReadyState(state: number): void {
		this.#readyState = state;
		this.dispatchEvent({
			type: 'readystatechange',
			target: this,
			currentTarget: this,
			timeStamp: Date.now(),
		});
	}

	#fire(type: string, loaded: number, total: number): void {
		this.dispatchEvent({
			type,
			target: this,
			currentTarget: this,
			timeStamp: Date.now(),
			lengthComputable: total > 0,
			loaded,
			total,
		});
	}
}

/** Creates a realm-scoped VirtualXMLHttpRequest constructor bound to a default transport. */
export function createVirtualXMLHttpRequestClass(
	defaultOptions: VirtualXMLHttpRequestOptions | null = {},
): typeof VirtualXMLHttpRequest {
	const defaults = defaultOptions ?? {};
	return class BoundVirtualXMLHttpRequest extends VirtualXMLHttpRequest {
		constructor(options: VirtualXMLHttpRequestOptions | null = {}) {
			const opts = options ?? {};
			super({
				transport: opts.transport ?? defaults.transport,
				baseURL: opts.baseURL ?? defaults.baseURL,
			});
		}
	};
}

// ---------------------------------------------------------------------------
// 10. VirtualStorageManager, VirtualClipboard, VirtualNavigator
// ---------------------------------------------------------------------------

export interface VirtualStorageEstimate {
	quota: number;
	usage: number;
	usageDetails?: Record<string, number>;
}

export interface VirtualStorageManagerOptions {
	quota?: number;
	usage?: number | (() => number);
	persisted?: boolean;
	allowPersist?: boolean;
}

export class VirtualStorageManager {
	get [Symbol.toStringTag](): string {
		return 'StorageManager';
	}

	readonly #quota: number;
	readonly #usage: number | (() => number);
	#persisted: boolean;
	readonly #allowPersist: boolean;

	constructor(options: VirtualStorageManagerOptions | null = {}) {
		const opts = options ?? {};
		this.#quota = opts.quota ?? 50 * 1024 * 1024;
		this.#usage = opts.usage ?? 0;
		this.#persisted = Boolean(opts.persisted);
		this.#allowPersist = Boolean(opts.allowPersist);
	}

	async estimate(): Promise<VirtualStorageEstimate> {
		const usage =
			typeof this.#usage === 'function' ? this.#usage() : this.#usage;
		return {
			quota: this.#quota,
			usage,
		};
	}

	async persisted(): Promise<boolean> {
		return this.#persisted;
	}

	async persist(): Promise<boolean> {
		if (this.#allowPersist) {
			this.#persisted = true;
		}
		return this.#persisted;
	}
}

export class VirtualClipboard {
	get [Symbol.toStringTag](): string {
		return 'Clipboard';
	}

	#text = '';

	async readText(): Promise<string> {
		return this.#text;
	}

	async writeText(data: string): Promise<void> {
		this.#text = String(data);
	}

	async read(): Promise<VirtualBlob[]> {
		return this.#text
			? [new VirtualBlob([this.#text], { type: 'text/plain' })]
			: [];
	}

	async write(items: Iterable<VirtualBlob | string>): Promise<void> {
		let out = '';
		for (const item of items) {
			if (item instanceof VirtualBlob) {
				out += await item.text();
			} else {
				out += String(item);
			}
		}
		this.#text = out;
	}
}

export interface VirtualNavigatorOptions {
	userAgent?: string;
	language?: string;
	languages?: readonly string[];
	platform?: string;
	hardwareConcurrency?: number;
	onLine?: boolean;
	cookieEnabled?: boolean;
	maxTouchPoints?: number;
	vendor?: string;
	webdriver?: boolean;
	pdfViewerEnabled?: boolean;
	storage?: VirtualStorageManager;
	clipboard?: VirtualClipboard;
	onSendBeacon?: (url: string, data?: VirtualBodyInit) => boolean;
}

export class VirtualNavigator {
	get [Symbol.toStringTag](): string {
		return 'Navigator';
	}

	readonly userAgent: string;
	readonly appCodeName = 'Mozilla';
	readonly appName = 'Netscape';
	readonly appVersion: string;
	readonly product = 'Gecko';
	readonly productSub = '20030107';
	readonly vendor: string;
	readonly vendorSub = '';
	readonly language: string;
	readonly languages: readonly string[];
	readonly platform: string;
	readonly hardwareConcurrency: number;
	readonly onLine: boolean;
	readonly cookieEnabled: boolean;
	readonly maxTouchPoints: number;
	readonly webdriver: boolean;
	readonly pdfViewerEnabled: boolean;
	readonly clipboard: VirtualClipboard;
	readonly storage: VirtualStorageManager;
	readonly #onSendBeacon:
		((url: string, data?: VirtualBodyInit) => boolean) | null;

	constructor(options: VirtualNavigatorOptions | null = {}) {
		const opts = options ?? {};
		this.userAgent =
			opts.userAgent ??
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
		this.appVersion = this.userAgent.startsWith('Mozilla/')
			? this.userAgent.slice('Mozilla/'.length)
			: this.userAgent;
		this.language = opts.language ?? 'en-US';
		const rawLanguages = opts.languages;
		this.languages = Object.freeze(
			rawLanguages ? [...rawLanguages] : [this.language, 'en'],
		);
		this.platform = opts.platform ?? 'Linux x86_64';
		this.hardwareConcurrency = opts.hardwareConcurrency ?? 4;
		this.onLine = opts.onLine ?? true;
		this.cookieEnabled = opts.cookieEnabled ?? true;
		this.maxTouchPoints = opts.maxTouchPoints ?? 0;
		this.vendor = opts.vendor ?? 'Google Inc.';
		this.webdriver = opts.webdriver ?? false;
		this.pdfViewerEnabled = opts.pdfViewerEnabled ?? true;
		this.clipboard = opts.clipboard ?? new VirtualClipboard();
		this.storage = opts.storage ?? new VirtualStorageManager();
		this.#onSendBeacon = opts.onSendBeacon ?? null;
	}

	sendBeacon(url: string | VirtualURL | URL, data?: VirtualBodyInit): boolean {
		const target = url instanceof VirtualURL ? url.href : String(url);
		if (this.#onSendBeacon) {
			return this.#onSendBeacon(target, data);
		}
		return true;
	}
}

// ---------------------------------------------------------------------------
// 11. VirtualScreenOrientation and VirtualScreen
// ---------------------------------------------------------------------------

export type VirtualOrientationType =
	| 'landscape-primary'
	| 'landscape-secondary'
	| 'portrait-primary'
	| 'portrait-secondary';

export class VirtualScreenOrientation extends VirtualEventEmitter {
	get [Symbol.toStringTag](): string {
		return 'ScreenOrientation';
	}

	#type: VirtualOrientationType;
	#angle: number;
	onchange: ((event: VirtualEventLike) => void) | null = null;

	constructor(type: VirtualOrientationType = 'landscape-primary', angle = 0) {
		super();
		this.#type = type;
		this.#angle = angle;
	}

	get type(): VirtualOrientationType {
		return this.#type;
	}

	get angle(): number {
		return this.#angle;
	}

	async lock(orientation: string): Promise<void> {
		if (
			orientation === 'landscape-primary' ||
			orientation === 'landscape-secondary' ||
			orientation === 'portrait-primary' ||
			orientation === 'portrait-secondary'
		) {
			this.#type = orientation;
			this.#angle =
				orientation === 'landscape-primary'
					? 0
					: orientation === 'portrait-primary'
						? 90
						: orientation === 'landscape-secondary'
							? 180
							: 270;
			this.dispatchEvent({
				type: 'change',
				target: this,
				currentTarget: this,
				timeStamp: Date.now(),
			});
			return;
		}
		if (
			orientation === 'landscape' ||
			orientation === 'portrait' ||
			orientation === 'any' ||
			orientation === 'natural'
		) {
			return;
		}
		throw new VirtualDOMException(
			`Unsupported orientation lock '${orientation}'.`,
			'NotSupportedError',
		);
	}

	unlock(): void {
		// No-op in virtual screen.
	}
}

export interface VirtualScreenOptions {
	width?: number;
	height?: number;
	availWidth?: number;
	availHeight?: number;
	availLeft?: number;
	availTop?: number;
	left?: number;
	top?: number;
	colorDepth?: number;
	pixelDepth?: number;
	orientationType?: VirtualOrientationType;
	orientationAngle?: number;
}

export class VirtualScreen {
	get [Symbol.toStringTag](): string {
		return 'Screen';
	}

	readonly width: number;
	readonly height: number;
	readonly availWidth: number;
	readonly availHeight: number;
	readonly availLeft: number;
	readonly availTop: number;
	readonly left: number;
	readonly top: number;
	readonly colorDepth: number;
	readonly pixelDepth: number;
	readonly orientation: VirtualScreenOrientation;

	constructor(options: VirtualScreenOptions | null = {}) {
		const opts = options ?? {};
		this.width = opts.width ?? 1920;
		this.height = opts.height ?? 1080;
		this.availWidth = opts.availWidth ?? this.width;
		this.availHeight = opts.availHeight ?? Math.max(0, this.height - 40);
		this.availLeft = opts.availLeft ?? 0;
		this.availTop = opts.availTop ?? 0;
		this.left = opts.left ?? 0;
		this.top = opts.top ?? 0;
		this.colorDepth = opts.colorDepth ?? 24;
		this.pixelDepth = opts.pixelDepth ?? this.colorDepth;
		this.orientation = new VirtualScreenOrientation(
			opts.orientationType ??
				(this.width >= this.height ? 'landscape-primary' : 'portrait-primary'),
			opts.orientationAngle ?? 0,
		);
	}
}

// ---------------------------------------------------------------------------
// 12. VirtualHistory
// ---------------------------------------------------------------------------

export type VirtualScrollRestoration = 'auto' | 'manual';

export interface VirtualHistoryOptions {
	url?: string;
	onNavigate?: (url: string, state: unknown) => void;
	onPopState?: (state: unknown, url: string) => void;
}

interface HistoryEntry {
	url: string;
	state: unknown;
}

export class VirtualHistory {
	get [Symbol.toStringTag](): string {
		return 'History';
	}

	#entries: HistoryEntry[];
	#index = 0;
	#scrollRestoration: VirtualScrollRestoration = 'auto';
	readonly #onNavigate: ((url: string, state: unknown) => void) | null;
	readonly #onPopState: ((state: unknown, url: string) => void) | null;

	constructor(options: VirtualHistoryOptions | null = {}) {
		const opts = options ?? {};
		const initialUrl = opts.url ?? 'https://example.invalid/';
		this.#entries = [{ url: initialUrl, state: null }];
		this.#onNavigate = opts.onNavigate ?? null;
		this.#onPopState = opts.onPopState ?? null;
	}

	get length(): number {
		return this.#entries.length;
	}

	get scrollRestoration(): VirtualScrollRestoration {
		return this.#scrollRestoration;
	}
	set scrollRestoration(value: VirtualScrollRestoration) {
		const next = String(value);
		if (next === 'auto' || next === 'manual') {
			this.#scrollRestoration = next;
		}
	}

	get state(): unknown {
		return this.#entries[this.#index].state;
	}

	get currentUrl(): string {
		return this.#entries[this.#index].url;
	}

	pushState(
		data: unknown,
		_unused: string,
		url?: string | VirtualURL | URL | null,
	): void {
		const clonedState = virtualStructuredClone(data);
		const nextUrl = this.#resolveSameOriginUrl(url);
		this.#entries = this.#entries.slice(0, this.#index + 1);
		this.#entries.push({ url: nextUrl, state: clonedState });
		this.#index = this.#entries.length - 1;
		this.#onNavigate?.(nextUrl, clonedState);
	}

	replaceState(
		data: unknown,
		_unused: string,
		url?: string | VirtualURL | URL | null,
	): void {
		const clonedState = virtualStructuredClone(data);
		const nextUrl = this.#resolveSameOriginUrl(url);
		this.#entries[this.#index] = { url: nextUrl, state: clonedState };
		this.#onNavigate?.(nextUrl, clonedState);
	}

	go(delta = 0): void {
		const n = Number(delta);
		const step = Number.isFinite(n) ? Math.trunc(n) : 0;
		if (step === 0) {
			const entry = this.#entries[this.#index];
			this.#onNavigate?.(entry.url, entry.state);
			return;
		}
		const target = this.#index + step;
		if (target < 0 || target >= this.#entries.length) {
			return;
		}
		this.#index = target;
		const entry = this.#entries[this.#index];
		this.#onNavigate?.(entry.url, entry.state);
		this.#onPopState?.(entry.state, entry.url);
	}

	back(): void {
		this.go(-1);
	}

	forward(): void {
		this.go(1);
	}

	#resolveSameOriginUrl(url?: string | VirtualURL | URL | null): string {
		const currentUrl = this.#entries[this.#index].url;
		if (url === undefined || url === null || url === '') {
			return currentUrl;
		}
		const currentParsed = new VirtualURL(currentUrl);
		const nextParsed = new VirtualURL(url, currentParsed);
		if (currentParsed.origin !== nextParsed.origin) {
			throw new VirtualDOMException(
				`A history state object with URL '${nextParsed.href}' cannot be created in a document with origin '${currentParsed.origin}'.`,
				'SecurityError',
			);
		}
		return nextParsed.href;
	}
}

// ---------------------------------------------------------------------------
// 13. VirtualConsole (all 19 MDN methods)
// ---------------------------------------------------------------------------

export type VirtualConsoleMethod =
	| 'log'
	| 'info'
	| 'warn'
	| 'error'
	| 'debug'
	| 'trace'
	| 'dir'
	| 'dirxml'
	| 'table'
	| 'group'
	| 'groupCollapsed'
	| 'groupEnd'
	| 'time'
	| 'timeLog'
	| 'timeEnd'
	| 'count'
	| 'countReset'
	| 'assert'
	| 'clear';

export interface VirtualConsoleEntry {
	readonly method: VirtualConsoleMethod;
	readonly args: readonly unknown[];
	readonly timestamp: number;
	readonly groupDepth: number;
	readonly label?: string;
	readonly durationMs?: number;
	readonly count?: number;
	readonly stack?: string;
}

export interface VirtualConsoleOptions {
	onEntry?: (entry: VirtualConsoleEntry) => void;
	now?: () => number;
}

export class VirtualConsole {
	get [Symbol.toStringTag](): string {
		return 'Console';
	}

	readonly #onEntry: ((entry: VirtualConsoleEntry) => void) | null;
	readonly #now: () => number;
	readonly #timers = new Map<string, number>();
	readonly #counts = new Map<string, number>();
	#groupDepth = 0;

	constructor(options: VirtualConsoleOptions | null = {}) {
		const opts = options ?? {};
		this.#onEntry = opts.onEntry ?? null;
		this.#now = opts.now ?? (() => Date.now());
	}

	#emit(
		method: VirtualConsoleMethod,
		args: unknown[],
		extra: Partial<
			Pick<VirtualConsoleEntry, 'label' | 'durationMs' | 'count' | 'stack'>
		> = {},
	): void {
		if (!this.#onEntry) return;
		this.#onEntry({
			method,
			args,
			timestamp: this.#now(),
			groupDepth: this.#groupDepth,
			...extra,
		});
	}

	log(...args: unknown[]): void {
		this.#emit('log', args);
	}

	info(...args: unknown[]): void {
		this.#emit('info', args);
	}

	warn(...args: unknown[]): void {
		this.#emit('warn', args);
	}

	error(...args: unknown[]): void {
		this.#emit('error', args);
	}

	debug(...args: unknown[]): void {
		this.#emit('debug', args);
	}

	trace(...args: unknown[]): void {
		const stack = new Error().stack ?? '';
		this.#emit('trace', args, { stack });
	}

	dir(item?: unknown, options?: unknown): void {
		this.#emit('dir', options === undefined ? [item] : [item, options]);
	}

	dirxml(...args: unknown[]): void {
		this.#emit('dirxml', args);
	}

	table(tabularData?: unknown, properties?: readonly string[]): void {
		this.#emit(
			'table',
			properties === undefined ? [tabularData] : [tabularData, properties],
		);
	}

	group(...label: unknown[]): void {
		this.#emit('group', label);
		this.#groupDepth++;
	}

	groupCollapsed(...label: unknown[]): void {
		this.#emit('groupCollapsed', label);
		this.#groupDepth++;
	}

	groupEnd(): void {
		if (this.#groupDepth > 0) {
			this.#groupDepth--;
		}
		this.#emit('groupEnd', []);
	}

	time(label = 'default'): void {
		const key = String(label);
		if (this.#timers.has(key)) {
			this.#emit('warn', [`Timer '${key}' already exists`], { label: key });
			return;
		}
		this.#timers.set(key, this.#now());
		this.#emit('time', [], { label: key });
	}

	timeLog(label = 'default', ...data: unknown[]): void {
		const key = String(label);
		const start = this.#timers.get(key);
		if (start === undefined) {
			this.#emit('warn', [`Timer '${key}' does not exist`], { label: key });
			return;
		}
		const durationMs = this.#now() - start;
		this.#emit('timeLog', data, { label: key, durationMs });
	}

	timeEnd(label = 'default'): void {
		const key = String(label);
		const start = this.#timers.get(key);
		if (start === undefined) {
			this.#emit('warn', [`Timer '${key}' does not exist`], { label: key });
			return;
		}
		const durationMs = this.#now() - start;
		this.#timers.delete(key);
		this.#emit('timeEnd', [], { label: key, durationMs });
	}

	count(label = 'default'): void {
		const key = String(label);
		const next = (this.#counts.get(key) ?? 0) + 1;
		this.#counts.set(key, next);
		this.#emit('count', [`${key}: ${next}`], { label: key, count: next });
	}

	countReset(label = 'default'): void {
		const key = String(label);
		if (!this.#counts.has(key)) {
			this.#emit('warn', [`Count for '${key}' does not exist`], { label: key });
			return;
		}
		this.#counts.delete(key);
		this.#emit('countReset', [], { label: key, count: 0 });
	}

	assert(condition?: boolean, ...data: unknown[]): void {
		if (condition) return;
		let payload: unknown[];
		if (data.length === 0) {
			payload = ['Assertion failed'];
		} else if (typeof data[0] === 'string') {
			data[0] = `Assertion failed: ${data[0]}`;
			payload = data;
		} else {
			payload = ['Assertion failed:', ...data];
		}
		this.#emit('assert', payload);
	}

	clear(): void {
		this.#emit('clear', []);
	}
}

// ---------------------------------------------------------------------------
// 14. VirtualPerformance
// ---------------------------------------------------------------------------

export class VirtualPerformanceEntry {
	get [Symbol.toStringTag](): string {
		return 'PerformanceEntry';
	}

	readonly name: string;
	readonly entryType: string;
	readonly startTime: number;
	readonly duration: number;

	constructor(
		name: string,
		entryType: string,
		startTime: number,
		duration: number,
	) {
		this.name = name;
		this.entryType = entryType;
		this.startTime = startTime;
		this.duration = duration;
	}

	toJSON(): Record<string, unknown> {
		return {
			name: this.name,
			entryType: this.entryType,
			startTime: this.startTime,
			duration: this.duration,
		};
	}
}

export interface VirtualPerformanceMarkOptions {
	detail?: unknown;
	startTime?: number;
}

export class VirtualPerformanceMark extends VirtualPerformanceEntry {
	override get [Symbol.toStringTag](): string {
		return 'PerformanceMark';
	}

	readonly detail: unknown;

	constructor(
		markName: string,
		markOptions: VirtualPerformanceMarkOptions | null = {},
	) {
		const opts = markOptions ?? {};
		const rawStart = opts.startTime;
		const startTime = rawStart !== undefined ? Number(rawStart) : 0;
		if (!Number.isFinite(startTime) || startTime < 0) {
			throw new TypeError(
				'PerformanceMark startTime must be a non-negative finite number.',
			);
		}
		super(String(markName), 'mark', startTime, 0);
		const rawDetail = opts.detail;
		this.detail =
			rawDetail !== undefined ? virtualStructuredClone(rawDetail) : null;
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			detail: this.detail,
		};
	}
}

export interface VirtualPerformanceMeasureOptions {
	detail?: unknown;
	start?: string | number;
	duration?: number;
	end?: string | number;
}

export class VirtualPerformanceMeasure extends VirtualPerformanceEntry {
	override get [Symbol.toStringTag](): string {
		return 'PerformanceMeasure';
	}

	readonly detail: unknown;

	constructor(
		measureName: string,
		startTime: number,
		duration: number,
		detail: unknown = null,
	) {
		super(String(measureName), 'measure', startTime, duration);
		this.detail = detail !== undefined ? virtualStructuredClone(detail) : null;
	}

	override toJSON(): Record<string, unknown> {
		return {
			...super.toJSON(),
			detail: this.detail,
		};
	}
}

export interface VirtualPerformanceOptions {
	timeOrigin?: number;
	now?: () => number;
}

export class VirtualPerformance {
	get [Symbol.toStringTag](): string {
		return 'Performance';
	}

	readonly timeOrigin: number;
	readonly #clock: () => number;
	readonly #baseTick: number;
	#entries: VirtualPerformanceEntry[] = [];

	constructor(options: VirtualPerformanceOptions | null = {}) {
		const opts = options ?? {};
		this.timeOrigin = opts.timeOrigin ?? Date.now();
		const customNow = opts.now;
		if (customNow) {
			this.#clock = customNow;
			this.#baseTick = 0;
		} else {
			const hostPerfNow =
				typeof globalThis.performance?.now === 'function'
					? () => globalThis.performance.now()
					: () => Date.now();
			this.#baseTick = hostPerfNow();
			this.#clock = () => hostPerfNow() - this.#baseTick;
		}
	}

	now(): number {
		return this.#clock();
	}

	mark(
		markName: string,
		markOptions: VirtualPerformanceMarkOptions | null = {},
	): VirtualPerformanceMark {
		const opts = markOptions ?? {};
		const rawStartTime = opts.startTime;
		const startTime =
			rawStartTime !== undefined ? Number(rawStartTime) : this.now();
		if (!Number.isFinite(startTime) || startTime < 0) {
			throw new TypeError(
				'PerformanceMark startTime must be a non-negative finite number.',
			);
		}
		const entry = new VirtualPerformanceMark(markName, {
			detail: opts.detail,
			startTime,
		});
		this.#entries.push(entry);
		return entry;
	}

	measure(
		measureName: string,
		startOrMeasureOptions?: string | VirtualPerformanceMeasureOptions,
		endMark?: string,
	): VirtualPerformanceMeasure {
		let startTime: number;
		let endTime: number;
		let detail: unknown = null;

		if (
			typeof startOrMeasureOptions === 'object' &&
			startOrMeasureOptions !== null
		) {
			if (endMark !== undefined) {
				throw new TypeError(
					'Cannot specify both measureOptions and endMark in performance.measure().',
				);
			}
			const { start, duration, end } = startOrMeasureOptions;
			detail = startOrMeasureOptions.detail ?? null;
			if (start === undefined && end === undefined) {
				throw new TypeError(
					'At least one of start or end must be provided in measureOptions.',
				);
			}
			if (start !== undefined && duration !== undefined && end !== undefined) {
				throw new TypeError(
					'Cannot specify start, duration, and end simultaneously.',
				);
			}

			const dur = duration !== undefined ? Number(duration) : undefined;
			if (dur !== undefined && !Number.isFinite(dur)) {
				throw new TypeError('PerformanceMeasure duration must be finite.');
			}
			const resolvedStart =
				start !== undefined ? this.#resolveTimestamp(start) : undefined;
			if (end !== undefined) {
				endTime = this.#resolveTimestamp(end);
			} else if (resolvedStart !== undefined && dur !== undefined) {
				endTime = resolvedStart + dur;
			} else {
				endTime = this.now();
			}

			if (resolvedStart !== undefined) {
				startTime = resolvedStart;
			} else if (dur !== undefined) {
				startTime = endTime - dur;
			} else {
				startTime = 0;
			}
		} else {
			startTime =
				startOrMeasureOptions !== undefined
					? this.#resolveTimestamp(startOrMeasureOptions)
					: 0;
			endTime =
				endMark !== undefined ? this.#resolveTimestamp(endMark) : this.now();
		}

		const entry = new VirtualPerformanceMeasure(
			measureName,
			startTime,
			endTime - startTime,
			detail,
		);
		this.#entries.push(entry);
		return entry;
	}

	getEntries(): VirtualPerformanceEntry[] {
		const entries = this.#entries;
		const len = entries.length;
		if (len === 0) return [];
		if (len === 1) return [entries[0]];
		const out = entries.slice();
		let sorted = true;
		let prev = out[0].startTime;
		for (let i = 1; i < len; i++) {
			const cur = out[i].startTime;
			if (cur < prev) {
				sorted = false;
				break;
			}
			prev = cur;
		}
		if (!sorted) out.sort((a, b) => a.startTime - b.startTime);
		return out;
	}

	getEntriesByName(name: string, type?: string): VirtualPerformanceEntry[] {
		const targetName = String(name);
		const entries = this.#entries;
		const out: VirtualPerformanceEntry[] = [];
		for (let i = 0; i < entries.length; i++) {
			const e = entries[i];
			if (e.name === targetName && (type === undefined || e.entryType === type))
				out.push(e);
		}
		if (out.length > 1) {
			let sorted = true;
			let prev = out[0].startTime;
			for (let i = 1; i < out.length; i++) {
				const cur = out[i].startTime;
				if (cur < prev) {
					sorted = false;
					break;
				}
				prev = cur;
			}
			if (!sorted) out.sort((a, b) => a.startTime - b.startTime);
		}
		return out;
	}

	getEntriesByType(type: string): VirtualPerformanceEntry[] {
		const targetType = String(type);
		const entries = this.#entries;
		const out: VirtualPerformanceEntry[] = [];
		for (let i = 0; i < entries.length; i++) {
			const e = entries[i];
			if (e.entryType === targetType) out.push(e);
		}
		if (out.length > 1) {
			let sorted = true;
			let prev = out[0].startTime;
			for (let i = 1; i < out.length; i++) {
				const cur = out[i].startTime;
				if (cur < prev) {
					sorted = false;
					break;
				}
				prev = cur;
			}
			if (!sorted) out.sort((a, b) => a.startTime - b.startTime);
		}
		return out;
	}

	clearMarks(markName?: string): void {
		const entries = this.#entries;
		const n = entries.length;
		if (n === 0) return;
		let w = 0;
		if (markName === undefined) {
			for (let i = 0; i < n; i++) {
				const e = entries[i];
				if (e.entryType !== 'mark') {
					if (w !== i) entries[w] = e;
					w++;
				}
			}
		} else {
			const target = String(markName);
			for (let i = 0; i < n; i++) {
				const e = entries[i];
				if (!(e.entryType === 'mark' && e.name === target)) {
					if (w !== i) entries[w] = e;
					w++;
				}
			}
		}
		if (w !== n) entries.length = w;
	}

	clearMeasures(measureName?: string): void {
		const entries = this.#entries;
		const n = entries.length;
		if (n === 0) return;
		let w = 0;
		if (measureName === undefined) {
			for (let i = 0; i < n; i++) {
				const e = entries[i];
				if (e.entryType !== 'measure') {
					if (w !== i) entries[w] = e;
					w++;
				}
			}
		} else {
			const target = String(measureName);
			for (let i = 0; i < n; i++) {
				const e = entries[i];
				if (!(e.entryType === 'measure' && e.name === target)) {
					if (w !== i) entries[w] = e;
					w++;
				}
			}
		}
		if (w !== n) entries.length = w;
	}

	toJSON(): Record<string, unknown> {
		return {
			timeOrigin: this.timeOrigin,
		};
	}

	#resolveTimestamp(ref: string | number): number {
		if (typeof ref === 'number') {
			if (!Number.isFinite(ref) || ref < 0) {
				throw new TypeError('Timestamp must be a finite non-negative number.');
			}
			return ref;
		}
		const target = String(ref);
		for (let i = this.#entries.length - 1; i >= 0; i--) {
			const entry = this.#entries[i];
			if (entry.entryType === 'mark' && entry.name === target) {
				return entry.startTime;
			}
		}
		throw new VirtualDOMException(
			`The mark '${target}' does not exist.`,
			'SyntaxError',
		);
	}
}

// ---------------------------------------------------------------------------
// 15. virtualReportError
// ---------------------------------------------------------------------------

export type VirtualErrorSink = (error: unknown) => void;

export function virtualReportError(
	error: unknown,
	sink?: VirtualErrorSink,
): void {
	if (typeof sink === 'function') {
		sink(error);
	}
}

export function createVirtualReportError(
	sink: VirtualErrorSink,
): (error: unknown) => void {
	return (error: unknown) => {
		virtualReportError(error, sink);
	};
}
