// Real JavaScript bytecode compiler, AOT optimizer, ESTG v1 binary cachedData
// serializer, Tier 1 stack VM with per-site Inline Caches, and Tier 2 JIT
// promotion for StompRealm and StompVM.
//
// Zero import-time side effects, tree-shakeable, and works identically in
// Node, browsers, Workers, and strict-CSP environments.

import { sha256Bytes } from '../sha';

export { sha256Bytes };

export type ExecutionMode = 'tiered' | 'bytecode' | 'native';
export type ExecutionTier = 'bytecode' | 'jit' | 'native';

export interface AOTOptimizationStats {
	readonly originalOps: number;
	readonly optimizedOps: number;
	readonly foldedConstants: number;
	readonly deadBranchesEliminated: number;
	readonly peepholeEliminated: number;
}

export interface BytecodeRuntimeStats {
	tier: ExecutionTier;
	aotOptimizedOps: number;
	jitPromotions: number;
	icHits: number;
	icMisses: number;
	cachedDataHits: number;
	cachedDataRejected: number;
	bytecodeSize: number;
	originalOps: number;
	optimizedOps: number;
}

// ---- ESTG v1 Binary Format Constants -----------------------------------------

export const ESTG_MAGIC = new Uint8Array([0x45, 0x53, 0x54, 0x47]); // "ESTG"
export const ESTG_VERSION = 1;
// Exact 56-byte ESTG v1 O(1) header matching estrogen 9c3cf47:
// [0..4] magic="ESTG", [4..8] u32le version=1, [8..12] u32le flags,
// [12..16] u32le payload_len, [16..24] u64le source_byte_len,
// [24..56] raw 32-byte source_sha256, [56..] payload.
export const ESTG_HEADER_BYTES = 56;
export const IR_FLAG_HAS_AOT_HEADER = 1 << 0;
const ESTG_FLAG_HAS_V8_CACHE = 1 << 1;
const ESTG_FLAG_HAS_BYTECODE = 1 << 2;
const ESTG_KNOWN_FLAGS =
	IR_FLAG_HAS_AOT_HEADER | ESTG_FLAG_HAS_V8_CACHE | ESTG_FLAG_HAS_BYTECODE;

// ---- Opcode Table ------------------------------------------------------------

export const OP = {
	PUSH_CONST: 0x01,
	PUSH_UNDEF: 0x02,
	PUSH_NULL: 0x03,
	PUSH_TRUE: 0x04,
	PUSH_FALSE: 0x05,
	POP: 0x06,
	DUP: 0x07,

	LOAD_LOCAL: 0x10,
	STORE_LOCAL: 0x11,
	LOAD_UPVALUE: 0x12,
	STORE_UPVALUE: 0x13,
	LOAD_GLOBAL: 0x14,
	STORE_GLOBAL: 0x15,
	LOAD_THIS: 0x16,

	GET_PROP_IC: 0x20,
	SET_PROP: 0x21,
	GET_ELEM: 0x22,
	SET_ELEM: 0x23,
	MAKE_ARRAY: 0x24,
	MAKE_OBJECT: 0x25,
	MAKE_CLOSURE: 0x26,

	ADD: 0x30,
	SUB: 0x31,
	MUL: 0x32,
	DIV: 0x33,
	MOD: 0x34,
	POW: 0x35,
	BIT_AND: 0x36,
	BIT_OR: 0x37,
	BIT_XOR: 0x38,
	SHL: 0x39,
	SHR: 0x3a,
	USHR: 0x3b,

	EQ: 0x40,
	NEQ: 0x41,
	STRICT_EQ: 0x42,
	STRICT_NEQ: 0x43,
	LT: 0x44,
	LTE: 0x45,
	GT: 0x46,
	GTE: 0x47,
	IN: 0x48,
	INSTANCEOF: 0x49,

	NEG: 0x50,
	POS: 0x51,
	NOT: 0x52,
	BIT_NOT: 0x53,
	TYPEOF: 0x54,

	JUMP: 0x60,
	JUMP_IF_FALSE: 0x61,
	JUMP_IF_TRUE: 0x62,
	LOOP_BACKEDGE: 0x63,
	JUMP_IF_NOT_NULLISH: 0x64,

	CALL: 0x70,
	CALL_METHOD: 0x71,
	CALL_ELEM: 0x7a,
	CONSTRUCT: 0x72,
	RETURN: 0x73,
	THROW: 0x74,
	TRY_ENTER: 0x75,
	TRY_EXIT: 0x76,
	FINALLY_ENTER: 0x77,
	FINALLY_EXIT: 0x78,
	FINALLY_END: 0x79,
	HALT: 0x7f,
} as const;

// ---- Checksum ----------------------------------------------------------------

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function fnv32(bytes: Uint8Array, start = 0, end = bytes.length): number {
	let h = 0x811c9dc5;
	for (let i = start; i < end; i++) {
		h ^= bytes[i];
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

// ---- Lexer & Recursive-Descent JS Parser -------------------------------------

type TokKind = 'num' | 'str' | 'ident' | 'punc' | 'eof';

interface Token {
	kind: TokKind;
	val: string;
	line: number;
	col: number;
}

const TOK_IDENT_START = 1;
const TOK_IDENT_CONT = 2;
const TOK_DIGIT = 4;
const TOK_HEX = 8;
const TOK_CHAR_FLAGS = new Uint8Array(128);
for (let c = 48; c <= 57; c++) {
	TOK_CHAR_FLAGS[c] = TOK_IDENT_CONT | TOK_DIGIT | TOK_HEX;
}
for (let c = 65; c <= 90; c++) {
	TOK_CHAR_FLAGS[c] =
		TOK_IDENT_START | TOK_IDENT_CONT | (c <= 70 ? TOK_HEX : 0);
}
for (let c = 97; c <= 122; c++) {
	TOK_CHAR_FLAGS[c] =
		TOK_IDENT_START | TOK_IDENT_CONT | (c <= 102 ? TOK_HEX : 0);
}
TOK_CHAR_FLAGS[95] = TOK_IDENT_START | TOK_IDENT_CONT; // '_'
TOK_CHAR_FLAGS[36] = TOK_IDENT_START | TOK_IDENT_CONT; // '$'

function hexDigitVal(c: number): number {
	if (c >= 48 && c <= 57) return c - 48;
	if (c >= 65 && c <= 70) return c - 55;
	if (c >= 97 && c <= 102) return c - 87;
	return -1;
}

function tokenize(src: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = 1;
	let col = 1;
	const n = src.length;

	while (i < n) {
		const c = src.charCodeAt(i);
		if (c === 32 || c === 9) {
			i++;
			col++;
			continue;
		}
		if (c === 10 || c === 13 || c === 8232 || c === 8233) {
			if (c === 13 && i + 1 < n && src.charCodeAt(i + 1) === 10) i++;
			i++;
			line++;
			col = 1;
			continue;
		}
		// Line comment
		if (c === 47 && i + 1 < n && src.charCodeAt(i + 1) === 47) {
			i += 2;
			col += 2;
			while (i < n) {
				const ch = src.charCodeAt(i);
				if (ch === 10 || ch === 13 || ch === 8232 || ch === 8233) break;
				i++;
				col++;
			}
			continue;
		}
		// Block comment
		if (c === 47 && i + 1 < n && src.charCodeAt(i + 1) === 42) {
			i += 2;
			col += 2;
			while (
				i + 1 < n &&
				!(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)
			) {
				const ch = src.charCodeAt(i);
				if (ch === 10 || ch === 13 || ch === 8232 || ch === 8233) {
					if (ch === 13 && i + 1 < n && src.charCodeAt(i + 1) === 10) i++;
					line++;
					col = 1;
				} else {
					col++;
				}
				i++;
			}
			if (i + 1 >= n) {
				throw new SyntaxError('Unterminated block comment');
			}
			i += 2;
			col += 2;
			continue;
		}
		// String literal
		if (c === 34 || c === 39) {
			const startLine = line;
			const startCol = col;
			const quote = c;
			i++;
			col++;
			const segStartInitial = i;
			let segStart = segStartInitial;
			let out = '';
			let hasEscape = false;
			while (i < n) {
				const sc = src.charCodeAt(i);
				if (sc === quote) break;
				if (sc === 92 && i + 1 < n) {
					if (!hasEscape) {
						hasEscape = true;
						out = src.slice(segStart, i);
					} else if (i > segStart) {
						out += src.slice(segStart, i);
					}
					const esc = src.charCodeAt(i + 1);
					if (esc === 110) {
						out += '\n';
						i += 2;
						col += 2;
					} else if (esc === 114) {
						out += '\r';
						i += 2;
						col += 2;
					} else if (esc === 116) {
						out += '\t';
						i += 2;
						col += 2;
					} else if (esc === 98) {
						out += '\b';
						i += 2;
						col += 2;
					} else if (esc === 102) {
						out += '\f';
						i += 2;
						col += 2;
					} else if (esc === 118) {
						out += '\v';
						i += 2;
						col += 2;
					} else if (esc === 48) {
						// `\0` followed by a decimal digit is a legacy octal escape; bail to native.
						if (
							i + 2 < n &&
							src.charCodeAt(i + 2) >= 48 &&
							src.charCodeAt(i + 2) <= 57
						) {
							throw new SyntaxError('Legacy octal escape uses native backend');
						}
						out += '\0';
						i += 2;
						col += 2;
					} else if (esc === 120) {
						// Hex escape \xHH
						if (i + 3 >= n) {
							throw new SyntaxError(`Invalid hex escape at ${line}:${col}`);
						}
						const d0 = hexDigitVal(src.charCodeAt(i + 2));
						const d1 = hexDigitVal(src.charCodeAt(i + 3));
						if (d0 < 0 || d1 < 0) {
							throw new SyntaxError(`Invalid hex escape at ${line}:${col}`);
						}
						out += String.fromCharCode((d0 << 4) | d1);
						i += 4;
						col += 4;
					} else if (esc === 117) {
						// Unicode escape \uHHHH or \u{H...}
						if (i + 2 < n && src.charCodeAt(i + 2) === 123) {
							const close = src.indexOf('}', i + 3);
							if (close === -1) {
								throw new SyntaxError(
									`Unterminated unicode escape at ${line}:${col}`,
								);
							}
							if (close === i + 3) {
								throw new SyntaxError(
									`Invalid unicode escape at ${line}:${col}`,
								);
							}
							let cp = 0;
							for (let k = i + 3; k < close; k++) {
								const v = hexDigitVal(src.charCodeAt(k));
								if (v < 0) {
									throw new SyntaxError(
										`Invalid unicode escape at ${line}:${col}`,
									);
								}
								cp = (cp << 4) | v;
								if (cp > 0x10ffff) {
									throw new SyntaxError(
										`Unicode code point out of range at ${line}:${col}`,
									);
								}
							}
							out += String.fromCodePoint(cp);
							col += close + 1 - i;
							i = close + 1;
						} else {
							if (i + 5 >= n) {
								throw new SyntaxError(
									`Invalid unicode escape at ${line}:${col}`,
								);
							}
							const u0 = hexDigitVal(src.charCodeAt(i + 2));
							const u1 = hexDigitVal(src.charCodeAt(i + 3));
							const u2 = hexDigitVal(src.charCodeAt(i + 4));
							const u3 = hexDigitVal(src.charCodeAt(i + 5));
							if (u0 < 0 || u1 < 0 || u2 < 0 || u3 < 0) {
								throw new SyntaxError(
									`Invalid unicode escape at ${line}:${col}`,
								);
							}
							out += String.fromCharCode(
								(u0 << 12) | (u1 << 8) | (u2 << 4) | u3,
							);
							i += 6;
							col += 6;
						}
					} else if (esc >= 49 && esc <= 55) {
						// Legacy octal escape \1..\7
						throw new SyntaxError('Legacy octal escape uses native backend');
					} else if (
						esc === 10 ||
						esc === 13 ||
						esc === 0x2028 ||
						esc === 0x2029
					) {
						// Line continuation
						throw new SyntaxError('Line continuation uses native backend');
					} else {
						out += src[i + 1];
						i += 2;
						col += 2;
					}
					segStart = i;
				} else {
					i++;
					col++;
				}
			}
			if (i >= n)
				throw new SyntaxError(
					`Unterminated string at ${startLine}:${startCol}`,
				);
			const val = hasEscape
				? i > segStart
					? out + src.slice(segStart, i)
					: out
				: src.slice(segStartInitial, i);
			i++;
			col++;
			tokens.push({ kind: 'str', val, line: startLine, col: startCol });
			continue;
		}
		// Number literal
		const flags = c < 128 ? TOK_CHAR_FLAGS[c] : 0;
		if (
			(flags & TOK_DIGIT) !== 0 ||
			(c === 46 &&
				i + 1 < n &&
				src.charCodeAt(i + 1) >= 48 &&
				src.charCodeAt(i + 1) <= 57)
		) {
			const startLine = line;
			const startCol = col;
			const start = i;
			if (c === 48 && i + 1 < n) {
				const c1 = src.charCodeAt(i + 1);
				if (c1 === 120 || c1 === 88) {
					i += 2;
					col += 2;
					while (i < n) {
						const hc = src.charCodeAt(i);
						if (hc >= 128 || (TOK_CHAR_FLAGS[hc] & TOK_HEX) === 0) break;
						i++;
						col++;
					}
					if (
						i < n &&
						(src.charCodeAt(i) === 110 || src.charCodeAt(i) === 95)
					) {
						throw new SyntaxError(
							'BigInt/numeric separator uses native backend',
						);
					}
					tokens.push({
						kind: 'num',
						val: src.slice(start, i),
						line: startLine,
						col: startCol,
					});
					continue;
				}
				if (c1 === 98 || c1 === 66 || c1 === 111 || c1 === 79) {
					// Binary (0b/0B) and octal (0o/0O) literals bail to native evaluation
					// instead of misparsing as `0` followed by an ASI identifier.
					throw new SyntaxError('Binary/octal literal uses native backend');
				}
			}
			while (i < n) {
				const dc = src.charCodeAt(i);
				if (dc < 48 || dc > 57) break;
				i++;
				col++;
			}
			if (i < n && src.charCodeAt(i) === 46) {
				i++;
				col++;
				while (i < n) {
					const dc = src.charCodeAt(i);
					if (dc < 48 || dc > 57) break;
					i++;
					col++;
				}
			}
			if (i < n) {
				const ec = src.charCodeAt(i);
				if (ec === 101 || ec === 69) {
					i++;
					col++;
					if (i < n) {
						const sc = src.charCodeAt(i);
						if (sc === 43 || sc === 45) {
							i++;
							col++;
						}
					}
					while (i < n) {
						const dc = src.charCodeAt(i);
						if (dc < 48 || dc > 57) break;
						i++;
						col++;
					}
				}
			}
			if (i < n && (src.charCodeAt(i) === 110 || src.charCodeAt(i) === 95)) {
				// BigInt (`1n`) and numeric separators (`1_000`) bail to native evaluation
				// instead of misparsing as `1` followed by an ASI identifier.
				throw new SyntaxError('BigInt/numeric separator uses native backend');
			}
			tokens.push({
				kind: 'num',
				val: src.slice(start, i),
				line: startLine,
				col: startCol,
			});
			continue;
		}
		// Identifier / keyword
		if ((flags & TOK_IDENT_START) !== 0) {
			const startLine = line;
			const startCol = col;
			const start = i;
			i++;
			col++;
			while (i < n) {
				const ic = src.charCodeAt(i);
				if (ic >= 128 || (TOK_CHAR_FLAGS[ic] & TOK_IDENT_CONT) === 0) break;
				i++;
				col++;
			}
			tokens.push({
				kind: 'ident',
				val: src.slice(start, i),
				line: startLine,
				col: startCol,
			});
			continue;
		}
		// Punctuators (longest match first via direct char-code switch)
		const c1 = i + 1 < n ? src.charCodeAt(i + 1) : 0;
		switch (c) {
			case 40: // (
			case 41: // )
			case 44: // ,
			case 46: // .
			case 58: // :
			case 59: // ;
			case 91: // [
			case 93: // ]
			case 94: // ^
			case 123: // {
			case 125: // }
			case 126: // ~
				tokens.push({ kind: 'punc', val: src[i], line, col });
				i++;
				col++;
				continue;
			case 61: // = == === =>
				if (c1 === 61) {
					if (i + 2 < n && src.charCodeAt(i + 2) === 61) {
						tokens.push({ kind: 'punc', val: '===', line, col });
						i += 3;
						col += 3;
					} else {
						tokens.push({ kind: 'punc', val: '==', line, col });
						i += 2;
						col += 2;
					}
				} else if (c1 === 62) {
					tokens.push({ kind: 'punc', val: '=>', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '=', line, col });
					i++;
					col++;
				}
				continue;
			case 33: // ! != !==
				if (c1 === 61) {
					if (i + 2 < n && src.charCodeAt(i + 2) === 61) {
						tokens.push({ kind: 'punc', val: '!==', line, col });
						i += 3;
						col += 3;
					} else {
						tokens.push({ kind: 'punc', val: '!=', line, col });
						i += 2;
						col += 2;
					}
				} else {
					tokens.push({ kind: 'punc', val: '!', line, col });
					i++;
					col++;
				}
				continue;
			case 43: // + ++ +=
				if (c1 === 43) {
					tokens.push({ kind: 'punc', val: '++', line, col });
					i += 2;
					col += 2;
				} else if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '+=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '+', line, col });
					i++;
					col++;
				}
				continue;
			case 45: // - -- -=
				if (c1 === 45) {
					tokens.push({ kind: 'punc', val: '--', line, col });
					i += 2;
					col += 2;
				} else if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '-=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '-', line, col });
					i++;
					col++;
				}
				continue;
			case 42: // * ** **= *=
				if (c1 === 42) {
					if (i + 2 < n && src.charCodeAt(i + 2) === 61) {
						tokens.push({ kind: 'punc', val: '**=', line, col });
						i += 3;
						col += 3;
					} else {
						tokens.push({ kind: 'punc', val: '**', line, col });
						i += 2;
						col += 2;
					}
				} else if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '*=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '*', line, col });
					i++;
					col++;
				}
				continue;
			case 47: // / /=
				if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '/=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '/', line, col });
					i++;
					col++;
				}
				continue;
			case 37: // % %=
				if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '%=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '%', line, col });
					i++;
					col++;
				}
				continue;
			case 60: // < << <<= <=
				if (c1 === 60) {
					if (i + 2 < n && src.charCodeAt(i + 2) === 61) {
						tokens.push({ kind: 'punc', val: '<<=', line, col });
						i += 3;
						col += 3;
					} else {
						tokens.push({ kind: 'punc', val: '<<', line, col });
						i += 2;
						col += 2;
					}
				} else if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '<=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '<', line, col });
					i++;
					col++;
				}
				continue;
			case 62: // > >> >>= >>> >>>= >=
				if (c1 === 62) {
					const c2 = i + 2 < n ? src.charCodeAt(i + 2) : 0;
					if (c2 === 62) {
						if (i + 3 < n && src.charCodeAt(i + 3) === 61) {
							tokens.push({ kind: 'punc', val: '>>>=', line, col });
							i += 4;
							col += 4;
						} else {
							tokens.push({ kind: 'punc', val: '>>>', line, col });
							i += 3;
							col += 3;
						}
					} else if (c2 === 61) {
						tokens.push({ kind: 'punc', val: '>>=', line, col });
						i += 3;
						col += 3;
					} else {
						tokens.push({ kind: 'punc', val: '>>', line, col });
						i += 2;
						col += 2;
					}
				} else if (c1 === 61) {
					tokens.push({ kind: 'punc', val: '>=', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '>', line, col });
					i++;
					col++;
				}
				continue;
			case 38: // & &&
				if (c1 === 38) {
					tokens.push({ kind: 'punc', val: '&&', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '&', line, col });
					i++;
					col++;
				}
				continue;
			case 124: // | ||
				if (c1 === 124) {
					tokens.push({ kind: 'punc', val: '||', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '|', line, col });
					i++;
					col++;
				}
				continue;
			case 63: // ? ??
				if (c1 === 63) {
					tokens.push({ kind: 'punc', val: '??', line, col });
					i += 2;
					col += 2;
				} else {
					tokens.push({ kind: 'punc', val: '?', line, col });
					i++;
					col++;
				}
				continue;
			default:
				break;
		}
		throw new SyntaxError(`Unsupported token "${src[i]}" at ${line}:${col}`);
	}

	tokens.push({ kind: 'eof', val: '', line, col });
	return tokens;
}

// ---- AST Nodes ---------------------------------------------------------------

type Expr =
	| {
			type: 'Literal';
			value: number | string | boolean | null | undefined;
			line: number;
			col: number;
	  }
	| { type: 'Ident'; name: string; line: number; col: number }
	| { type: 'Unary'; op: string; arg: Expr; line: number; col: number }
	| {
			type: 'Binary';
			op: string;
			left: Expr;
			right: Expr;
			line: number;
			col: number;
	  }
	| {
			type: 'Logical';
			op: '&&' | '||' | '??';
			left: Expr;
			right: Expr;
			line: number;
			col: number;
	  }
	| {
			type: 'Cond';
			test: Expr;
			cons: Expr;
			alt: Expr;
			line: number;
			col: number;
	  }
	| {
			type: 'Assign';
			op: string;
			left: Expr;
			right: Expr;
			line: number;
			col: number;
	  }
	| {
			type: 'Update';
			op: '++' | '--';
			arg: Expr;
			prefix: boolean;
			line: number;
			col: number;
	  }
	| {
			type: 'Member';
			obj: Expr;
			prop: Expr;
			computed: boolean;
			line: number;
			col: number;
	  }
	| {
			type: 'Call';
			callee: Expr;
			args: Expr[];
			isNew: boolean;
			line: number;
			col: number;
	  }
	| { type: 'Array'; elements: Expr[]; line: number; col: number }
	| {
			type: 'Object';
			props: Array<{ key: string; value: Expr }>;
			line: number;
			col: number;
	  }
	| {
			type: 'Function';
			name: string | null;
			params: string[];
			body: Stmt[];
			isArrow?: boolean;
			line: number;
			col: number;
	  };

type Stmt =
	| { type: 'ExprStmt'; expr: Expr; line: number; col: number }
	| {
			type: 'VarDecl';
			kind: 'var' | 'let' | 'const';
			decls: Array<{ name: string; init: Expr | null }>;
			line: number;
			col: number;
	  }
	| { type: 'Block'; body: Stmt[]; line: number; col: number }
	| {
			type: 'If';
			test: Expr;
			cons: Stmt;
			alt: Stmt | null;
			line: number;
			col: number;
	  }
	| { type: 'While'; test: Expr; body: Stmt; line: number; col: number }
	| {
			type: 'For';
			init: Stmt | Expr | null;
			test: Expr | null;
			update: Expr | null;
			body: Stmt;
			line: number;
			col: number;
	  }
	| { type: 'Return'; arg: Expr | null; line: number; col: number }
	| { type: 'Throw'; arg: Expr; line: number; col: number }
	| { type: 'Break'; line: number; col: number }
	| { type: 'Continue'; line: number; col: number }
	| {
			type: 'Try';
			block: Stmt[];
			handlerParam: string | null;
			handlerBody: Stmt[] | null;
			finalizer: Stmt[] | null;
			line: number;
			col: number;
	  }
	| {
			type: 'FuncDecl';
			name: string;
			params: string[];
			body: Stmt[];
			line: number;
			col: number;
	  }
	| { type: 'Empty'; line: number; col: number };

class Parser {
	private pos = 0;
	private parenExprs = new WeakSet<Expr>();
	constructor(private readonly tokens: Token[]) {}

	private peek(offset = 0): Token {
		return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
	}

	private next(): Token {
		const t = this.peek();
		if (this.pos < this.tokens.length - 1) this.pos++;
		return t;
	}

	private matchPunc(val: string): boolean {
		const t = this.peek();
		if (t.kind === 'punc' && t.val === val) {
			this.pos++;
			return true;
		}
		return false;
	}

	private expectPunc(val: string): Token {
		const t = this.peek();
		if (t.kind === 'punc' && t.val === val) {
			this.pos++;
			return t;
		}
		throw new SyntaxError(
			`Expected "${val}" but got "${t.val}" at ${t.line}:${t.col}`,
		);
	}

	private matchKeyword(kw: string): boolean {
		const t = this.peek();
		if (t.kind === 'ident' && t.val === kw) {
			this.pos++;
			return true;
		}
		return false;
	}

	private eatSemi(): void {
		this.matchPunc(';');
	}

	parseProgram(): Stmt[] {
		const body: Stmt[] = [];
		while (this.peek().kind !== 'eof') {
			body.push(this.parseStmt());
		}
		return body;
	}

	private parseStmt(): Stmt {
		const t = this.peek();
		if (t.kind === 'punc' && t.val === ';') {
			this.next();
			return { type: 'Empty', line: t.line, col: t.col };
		}
		if (t.kind === 'punc' && t.val === '{') {
			return this.parseBlock();
		}
		if (t.kind === 'ident') {
			if (t.val === 'var' || t.val === 'let' || t.val === 'const') {
				return this.parseVarDecl();
			}
			if (t.val === 'if') return this.parseIf();
			if (t.val === 'while') return this.parseWhile();
			if (t.val === 'for') return this.parseFor();
			if (t.val === 'return') return this.parseReturn();
			if (t.val === 'throw') return this.parseThrow();
			if (t.val === 'break') {
				this.next();
				this.eatSemi();
				return { type: 'Break', line: t.line, col: t.col };
			}
			if (t.val === 'continue') {
				this.next();
				this.eatSemi();
				return { type: 'Continue', line: t.line, col: t.col };
			}
			if (t.val === 'try') return this.parseTry();
			if (t.val === 'function') return this.parseFuncDecl();
			if (
				t.val === 'class' ||
				t.val === 'async' ||
				t.val === 'switch' ||
				t.val === 'do' ||
				t.val === 'with' ||
				t.val === 'import' ||
				t.val === 'export'
			) {
				throw new SyntaxError(`Unsupported statement keyword "${t.val}"`);
			}
		}
		const expr = this.parseExpr();
		this.eatSemi();
		return { type: 'ExprStmt', expr, line: t.line, col: t.col };
	}

	private parseBlock(): Stmt {
		const t = this.expectPunc('{');
		const body: Stmt[] = [];
		while (
			!(this.peek().kind === 'punc' && this.peek().val === '}') &&
			this.peek().kind !== 'eof'
		) {
			body.push(this.parseStmt());
		}
		this.expectPunc('}');
		return { type: 'Block', body, line: t.line, col: t.col };
	}

	private parseVarDecl(eatTrailingSemi = true): Stmt {
		const t = this.next();
		const kind = t.val as 'var' | 'let' | 'const';
		const decls: Array<{ name: string; init: Expr | null }> = [];
		do {
			const id = this.next();
			if (id.kind !== 'ident') {
				throw new SyntaxError(
					`Expected identifier in ${kind} declaration at ${id.line}:${id.col}`,
				);
			}
			let init: Expr | null = null;
			if (this.matchPunc('=')) {
				init = this.parseAssign();
			}
			decls.push({ name: id.val, init });
		} while (this.matchPunc(','));
		if (eatTrailingSemi) this.eatSemi();
		return { type: 'VarDecl', kind, decls, line: t.line, col: t.col };
	}

	private parseIf(): Stmt {
		const t = this.next();
		this.expectPunc('(');
		const test = this.parseExpr();
		this.expectPunc(')');
		const cons = this.parseStmt();
		let alt: Stmt | null = null;
		if (this.matchKeyword('else')) {
			alt = this.parseStmt();
		}
		return { type: 'If', test, cons, alt, line: t.line, col: t.col };
	}

	private parseWhile(): Stmt {
		const t = this.next();
		this.expectPunc('(');
		const test = this.parseExpr();
		this.expectPunc(')');
		const body = this.parseStmt();
		return { type: 'While', test, body, line: t.line, col: t.col };
	}

	private parseFor(): Stmt {
		const t = this.next();
		this.expectPunc('(');
		let init: Stmt | Expr | null = null;
		if (!this.matchPunc(';')) {
			const p = this.peek();
			if (
				p.kind === 'ident' &&
				(p.val === 'var' || p.val === 'let' || p.val === 'const')
			) {
				init = this.parseVarDecl(false);
				if (
					this.peek().kind === 'ident' &&
					(this.peek().val === 'in' || this.peek().val === 'of')
				) {
					throw new SyntaxError('for-in/for-of uses native backend');
				}
			} else {
				init = this.parseExpr();
			}
			this.expectPunc(';');
		}
		let test: Expr | null = null;
		if (!this.matchPunc(';')) {
			test = this.parseExpr();
			this.expectPunc(';');
		}
		let update: Expr | null = null;
		if (!this.matchPunc(')')) {
			update = this.parseExpr();
			this.expectPunc(')');
		}
		const body = this.parseStmt();
		return { type: 'For', init, test, update, body, line: t.line, col: t.col };
	}

	private parseReturn(): Stmt {
		const t = this.next();
		const next = this.peek();
		if (
			next.kind === 'eof' ||
			(next.kind === 'punc' && (next.val === ';' || next.val === '}')) ||
			next.line > t.line
		) {
			this.eatSemi();
			return { type: 'Return', arg: null, line: t.line, col: t.col };
		}
		const arg = this.parseExpr();
		this.eatSemi();
		return { type: 'Return', arg, line: t.line, col: t.col };
	}

	private parseThrow(): Stmt {
		const t = this.next();
		if (this.peek().line > t.line) {
			// ECMA-262 14.14: ThrowStatement forbids a LineTerminator after throw.
			throw new SyntaxError('Illegal newline after throw');
		}
		const arg = this.parseExpr();
		this.eatSemi();
		return { type: 'Throw', arg, line: t.line, col: t.col };
	}

	private parseTry(): Stmt {
		const t = this.next();
		const blockNode = this.parseBlock();
		const block = blockNode.type === 'Block' ? blockNode.body : [];
		let handlerParam: string | null = null;
		let handlerBody: Stmt[] | null = null;
		let finalizer: Stmt[] | null = null;
		if (this.matchKeyword('catch')) {
			if (this.matchPunc('(')) {
				const id = this.next();
				if (id.kind !== 'ident')
					throw new SyntaxError('Expected catch parameter');
				handlerParam = id.val;
				this.expectPunc(')');
			}
			const h = this.parseBlock();
			handlerBody = h.type === 'Block' ? h.body : [];
		}
		if (this.matchKeyword('finally')) {
			const f = this.parseBlock();
			finalizer = f.type === 'Block' ? f.body : [];
		}
		return {
			type: 'Try',
			block,
			handlerParam,
			handlerBody,
			finalizer,
			line: t.line,
			col: t.col,
		};
	}

	private parseFuncDecl(): Stmt {
		const t = this.next();
		const id = this.next();
		if (id.kind !== 'ident') throw new SyntaxError('Expected function name');
		const params = this.parseParamList();
		const block = this.parseBlock();
		return {
			type: 'FuncDecl',
			name: id.val,
			params,
			body: block.type === 'Block' ? block.body : [],
			line: t.line,
			col: t.col,
		};
	}

	private parseParamList(): string[] {
		this.expectPunc('(');
		const params: string[] = [];
		if (!this.matchPunc(')')) {
			do {
				const id = this.next();
				if (id.kind !== 'ident') {
					throw new SyntaxError(
						`Unsupported parameter "${id.val}" at ${id.line}:${id.col}`,
					);
				}
				params.push(id.val);
			} while (this.matchPunc(','));
			this.expectPunc(')');
		}
		return params;
	}

	private parseExpr(): Expr {
		return this.parseAssign();
	}

	private parseAssign(): Expr {
		// Check arrow function: `ident => ...` or `(a, b) => ...`
		const saved = this.pos;
		const arrow = this.tryParseArrow();
		if (arrow) return arrow;
		this.pos = saved;

		const left = this.parseCond();
		const t = this.peek();
		if (
			t.kind === 'punc' &&
			(t.val === '=' ||
				t.val === '+=' ||
				t.val === '-=' ||
				t.val === '*=' ||
				t.val === '/=' ||
				t.val === '%=')
		) {
			if (left.type !== 'Ident' && left.type !== 'Member') {
				throw new SyntaxError('Invalid left-hand side in assignment');
			}
			this.next();
			const right = this.parseAssign();
			return {
				type: 'Assign',
				op: t.val,
				left,
				right,
				line: t.line,
				col: t.col,
			};
		}
		return left;
	}

	private tryParseArrow(): Expr | null {
		const t = this.peek();
		const params: string[] = [];
		if (
			t.kind === 'ident' &&
			this.peek(1).kind === 'punc' &&
			this.peek(1).val === '=>'
		) {
			params.push(t.val);
			this.pos += 2;
		} else if (t.kind === 'punc' && t.val === '(') {
			this.pos++;
			if (!(this.peek().kind === 'punc' && this.peek().val === ')')) {
				while (true) {
					const p = this.peek();
					if (p.kind !== 'ident') return null;
					params.push(p.val);
					this.pos++;
					if (this.matchPunc(',')) continue;
					break;
				}
			}
			if (!this.matchPunc(')')) return null;
			if (!this.matchPunc('=>')) return null;
		} else {
			return null;
		}
		if (this.peek().kind === 'punc' && this.peek().val === '{') {
			const block = this.parseBlock();
			const body = block.type === 'Block' ? block.body : [];
			if (body.some(stmtContainsThis)) {
				throw new SyntaxError('arrow with lexical this uses native backend');
			}
			return {
				type: 'Function',
				name: null,
				params,
				body,
				isArrow: true,
				line: t.line,
				col: t.col,
			};
		}
		const expr = this.parseAssign();
		if (exprContainsThis(expr)) {
			throw new SyntaxError('arrow with lexical this uses native backend');
		}
		return {
			type: 'Function',
			name: null,
			params,
			body: [{ type: 'Return', arg: expr, line: t.line, col: t.col }],
			isArrow: true,
			line: t.line,
			col: t.col,
		};
	}

	private parseCond(): Expr {
		const test = this.parseNullish();
		if (this.matchPunc('?')) {
			const cons = this.parseAssign();
			this.expectPunc(':');
			const alt = this.parseAssign();
			return { type: 'Cond', test, cons, alt, line: test.line, col: test.col };
		}
		return test;
	}

	private parseNullish(): Expr {
		let left = this.parseOr();
		const isUnparenBoolLogical = (e: Expr): boolean =>
			e.type === 'Logical' &&
			(e.op === '||' || e.op === '&&') &&
			!this.parenExprs.has(e);
		while (this.matchPunc('??')) {
			// ECMA-262 13.13: mixing ?? with || or && without parentheses is a SyntaxError.
			if (isUnparenBoolLogical(left)) {
				throw new SyntaxError(
					'Cannot mix ?? with || or && without parentheses',
				);
			}
			const right = this.parseOr();
			if (isUnparenBoolLogical(right)) {
				throw new SyntaxError(
					'Cannot mix ?? with || or && without parentheses',
				);
			}
			left = {
				type: 'Logical',
				op: '??',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseOr(): Expr {
		let left = this.parseAnd();
		while (this.matchPunc('||')) {
			const right = this.parseAnd();
			left = {
				type: 'Logical',
				op: '||',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseAnd(): Expr {
		let left = this.parseBitOr();
		while (this.matchPunc('&&')) {
			const right = this.parseBitOr();
			left = {
				type: 'Logical',
				op: '&&',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseBitOr(): Expr {
		let left = this.parseBitXor();
		while (this.matchPunc('|')) {
			const right = this.parseBitXor();
			left = {
				type: 'Binary',
				op: '|',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseBitXor(): Expr {
		let left = this.parseBitAnd();
		while (this.matchPunc('^')) {
			const right = this.parseBitAnd();
			left = {
				type: 'Binary',
				op: '^',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseBitAnd(): Expr {
		let left = this.parseEquality();
		while (this.matchPunc('&')) {
			const right = this.parseEquality();
			left = {
				type: 'Binary',
				op: '&',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseEquality(): Expr {
		let left = this.parseRelational();
		while (true) {
			const t = this.peek();
			if (
				t.kind === 'punc' &&
				(t.val === '===' || t.val === '!==' || t.val === '==' || t.val === '!=')
			) {
				this.next();
				const right = this.parseRelational();
				left = {
					type: 'Binary',
					op: t.val,
					left,
					right,
					line: t.line,
					col: t.col,
				};
			} else break;
		}
		return left;
	}

	private parseRelational(): Expr {
		let left = this.parseShift();
		while (true) {
			const t = this.peek();
			if (
				(t.kind === 'punc' &&
					(t.val === '<' ||
						t.val === '<=' ||
						t.val === '>' ||
						t.val === '>=')) ||
				(t.kind === 'ident' && (t.val === 'in' || t.val === 'instanceof'))
			) {
				this.next();
				const right = this.parseShift();
				left = {
					type: 'Binary',
					op: t.val,
					left,
					right,
					line: t.line,
					col: t.col,
				};
			} else break;
		}
		return left;
	}

	private parseShift(): Expr {
		let left = this.parseAdd();
		while (true) {
			const t = this.peek();
			if (
				t.kind === 'punc' &&
				(t.val === '<<' || t.val === '>>' || t.val === '>>>')
			) {
				this.next();
				const right = this.parseAdd();
				left = {
					type: 'Binary',
					op: t.val,
					left,
					right,
					line: t.line,
					col: t.col,
				};
			} else break;
		}
		return left;
	}

	private parseAdd(): Expr {
		let left = this.parseMul();
		while (true) {
			const t = this.peek();
			if (t.kind === 'punc' && (t.val === '+' || t.val === '-')) {
				this.next();
				const right = this.parseMul();
				left = {
					type: 'Binary',
					op: t.val,
					left,
					right,
					line: t.line,
					col: t.col,
				};
			} else break;
		}
		return left;
	}

	private parseMul(): Expr {
		let left = this.parsePow();
		while (true) {
			const t = this.peek();
			if (
				t.kind === 'punc' &&
				(t.val === '*' || t.val === '/' || t.val === '%')
			) {
				this.next();
				const right = this.parsePow();
				left = {
					type: 'Binary',
					op: t.val,
					left,
					right,
					line: t.line,
					col: t.col,
				};
			} else break;
		}
		return left;
	}

	private parsePow(): Expr {
		const left = this.parseUnary();
		if (this.matchPunc('**')) {
			// ECMA-262 13.6: unparenthesized unary expressions (-, +, !, ~, typeof, void)
			// cannot appear on the left-hand side of **.
			if (left.type === 'Unary' && !this.parenExprs.has(left)) {
				throw new SyntaxError(
					'Unary operator used immediately before exponentiation expression',
				);
			}
			const right = this.parsePow();
			return {
				type: 'Binary',
				op: '**',
				left,
				right,
				line: left.line,
				col: left.col,
			};
		}
		return left;
	}

	private parseUnary(): Expr {
		const t = this.peek();
		if (
			(t.kind === 'punc' &&
				(t.val === '-' || t.val === '+' || t.val === '!' || t.val === '~')) ||
			(t.kind === 'ident' && (t.val === 'typeof' || t.val === 'void'))
		) {
			this.next();
			const arg = this.parseUnary();
			return { type: 'Unary', op: t.val, arg, line: t.line, col: t.col };
		}
		if (t.kind === 'ident' && t.val === 'delete') {
			// Bail to native evaluation so delete is never misparsed as a global read
			// followed by an ASI-terminated expression statement.
			throw new SyntaxError('Unsupported unary operator: delete');
		}
		if (t.kind === 'punc' && (t.val === '++' || t.val === '--')) {
			this.next();
			const arg = this.parsePostfix();
			if (arg.type !== 'Ident' && arg.type !== 'Member') {
				throw new SyntaxError(
					'Invalid left-hand side expression in prefix operation',
				);
			}
			return {
				type: 'Update',
				op: t.val,
				arg,
				prefix: true,
				line: t.line,
				col: t.col,
			};
		}
		return this.parsePostfix();
	}

	private parsePostfix(): Expr {
		const expr = this.parseCallOrMember();
		const t = this.peek();
		if (
			t.kind === 'punc' &&
			(t.val === '++' || t.val === '--') &&
			t.line === expr.line
		) {
			if (expr.type !== 'Ident' && expr.type !== 'Member') {
				throw new SyntaxError(
					'Invalid left-hand side expression in postfix operation',
				);
			}
			this.next();
			return {
				type: 'Update',
				op: t.val,
				arg: expr,
				prefix: false,
				line: t.line,
				col: t.col,
			};
		}
		return expr;
	}

	private parseCallOrMember(): Expr {
		const isNew = this.matchKeyword('new');
		let expr = this.parsePrimary();
		while (true) {
			const t = this.peek();
			if (t.kind === 'punc' && t.val === '.') {
				this.next();
				const prop = this.next();
				if (prop.kind !== 'ident')
					throw new SyntaxError('Expected property name');
				expr = {
					type: 'Member',
					obj: expr,
					prop: {
						type: 'Literal',
						value: prop.val,
						line: prop.line,
						col: prop.col,
					},
					computed: false,
					line: t.line,
					col: t.col,
				};
			} else if (t.kind === 'punc' && t.val === '[') {
				this.next();
				const prop = this.parseExpr();
				this.expectPunc(']');
				expr = {
					type: 'Member',
					obj: expr,
					prop,
					computed: true,
					line: t.line,
					col: t.col,
				};
			} else if (t.kind === 'punc' && t.val === '(') {
				this.next();
				const args: Expr[] = [];
				if (!this.matchPunc(')')) {
					do {
						args.push(this.parseAssign());
					} while (this.matchPunc(','));
					this.expectPunc(')');
				}
				expr = {
					type: 'Call',
					callee: expr,
					args,
					isNew,
					line: t.line,
					col: t.col,
				};
				if (isNew) return expr;
			} else break;
		}
		if (isNew) {
			return {
				type: 'Call',
				callee: expr,
				args: [],
				isNew: true,
				line: expr.line,
				col: expr.col,
			};
		}
		return expr;
	}

	private parsePrimary(): Expr {
		const t = this.peek();
		if (t.kind === 'num') {
			this.next();
			return {
				type: 'Literal',
				value: Number(t.val),
				line: t.line,
				col: t.col,
			};
		}
		if (t.kind === 'str') {
			this.next();
			return { type: 'Literal', value: t.val, line: t.line, col: t.col };
		}
		if (t.kind === 'ident') {
			if (t.val === 'true') {
				this.next();
				return { type: 'Literal', value: true, line: t.line, col: t.col };
			}
			if (t.val === 'false') {
				this.next();
				return { type: 'Literal', value: false, line: t.line, col: t.col };
			}
			if (t.val === 'null') {
				this.next();
				return { type: 'Literal', value: null, line: t.line, col: t.col };
			}
			if (t.val === 'undefined') {
				this.next();
				return { type: 'Literal', value: undefined, line: t.line, col: t.col };
			}
			if (t.val === 'function') {
				this.next();
				let name: string | null = null;
				if (this.peek().kind === 'ident') {
					name = this.next().val;
				}
				const params = this.parseParamList();
				const block = this.parseBlock();
				return {
					type: 'Function',
					name,
					params,
					body: block.type === 'Block' ? block.body : [],
					line: t.line,
					col: t.col,
				};
			}
			this.next();
			return { type: 'Ident', name: t.val, line: t.line, col: t.col };
		}
		if (t.kind === 'punc' && t.val === '(') {
			this.next();
			const expr = this.parseExpr();
			this.expectPunc(')');
			this.parenExprs.add(expr);
			return expr;
		}
		if (t.kind === 'punc' && t.val === '[') {
			this.next();
			const elements: Expr[] = [];
			if (!this.matchPunc(']')) {
				do {
					if (this.peek().kind === 'punc' && this.peek().val === ']') break;
					elements.push(this.parseAssign());
				} while (this.matchPunc(','));
				this.expectPunc(']');
			}
			return { type: 'Array', elements, line: t.line, col: t.col };
		}
		if (t.kind === 'punc' && t.val === '{') {
			this.next();
			const props: Array<{ key: string; value: Expr }> = [];
			if (!this.matchPunc('}')) {
				do {
					if (this.peek().kind === 'punc' && this.peek().val === '}') break;
					const k = this.next();
					if (k.kind !== 'ident' && k.kind !== 'str' && k.kind !== 'num') {
						throw new SyntaxError(`Unsupported object key "${k.val}"`);
					}
					if (this.matchPunc(':')) {
						const value = this.parseAssign();
						props.push({ key: k.val, value });
					} else if (k.kind === 'ident') {
						props.push({
							key: k.val,
							value: { type: 'Ident', name: k.val, line: k.line, col: k.col },
						});
					} else {
						throw new SyntaxError('Expected ":" in object literal');
					}
				} while (this.matchPunc(','));
				this.expectPunc('}');
			}
			return { type: 'Object', props, line: t.line, col: t.col };
		}
		throw new SyntaxError(`Unexpected token "${t.val}" at ${t.line}:${t.col}`);
	}
}

// ---- AOT Optimization Passes (Constant Folding, Algebraic, Dead Branch) ------

interface AOTCounters {
	foldedConstants: number;
	deadBranchesEliminated: number;
}

function evalConstBinary(op: string, a: unknown, b: unknown): unknown {
	const na = a as number;
	const nb = b as number;
	switch (op) {
		case '+':
			return (a as string) + (b as string);
		case '-':
			return na - nb;
		case '*':
			return na * nb;
		case '/':
			return na / nb;
		case '%':
			return na % nb;
		case '**':
			return na ** nb;
		case '&':
			return na & nb;
		case '|':
			return na | nb;
		case '^':
			return na ^ nb;
		case '<<':
			return na << nb;
		case '>>':
			return na >> nb;
		case '>>>':
			return na >>> nb;
		case '===':
			return a === b;
		case '!==':
			return a !== b;
		case '==':
			// eslint-disable-next-line eqeqeq -- intentional JS abstract equality
			return a == b;
		case '!=':
			// eslint-disable-next-line eqeqeq -- intentional JS abstract inequality
			return a != b;
		case '<':
			return na < nb;
		case '<=':
			return na <= nb;
		case '>':
			return na > nb;
		case '>=':
			return na >= nb;
		default:
			return undefined;
	}
}

function optimizeExpr(expr: Expr, c: AOTCounters): Expr {
	switch (expr.type) {
		case 'Literal':
		case 'Ident':
			return expr;
		case 'Unary': {
			const arg = optimizeExpr(expr.arg, c);
			if (arg.type === 'Literal') {
				let v: unknown;
				if (expr.op === '-') v = -(arg.value as number);
				else if (expr.op === '+') v = +(arg.value as number);
				else if (expr.op === '!') v = !arg.value;
				else if (expr.op === '~') v = ~(arg.value as number);
				else if (expr.op === 'typeof') v = typeof arg.value;
				else if (expr.op === 'void') v = undefined;
				else return { ...expr, arg };
				c.foldedConstants++;
				return {
					type: 'Literal',
					value: v as number | string | boolean | null | undefined,
					line: expr.line,
					col: expr.col,
				};
			}
			return { ...expr, arg };
		}
		case 'Binary': {
			const left = optimizeExpr(expr.left, c);
			const right = optimizeExpr(expr.right, c);
			if (
				left.type === 'Literal' &&
				right.type === 'Literal' &&
				expr.op !== 'in' &&
				expr.op !== 'instanceof'
			) {
				const v = evalConstBinary(expr.op, left.value, right.value);
				c.foldedConstants++;
				return {
					type: 'Literal',
					value: v as number | string | boolean | null | undefined,
					line: expr.line,
					col: expr.col,
				};
			}
			// Algebraic simplifications
			if (
				expr.op === '+' &&
				right.type === 'Literal' &&
				right.value === 0 &&
				left.type === 'Literal' &&
				typeof left.value === 'number'
			) {
				c.foldedConstants++;
				return left;
			}
			if (
				expr.op === '*' &&
				right.type === 'Literal' &&
				right.value === 1 &&
				left.type === 'Literal' &&
				typeof left.value === 'number'
			) {
				c.foldedConstants++;
				return left;
			}
			if (
				expr.op === '*' &&
				left.type === 'Literal' &&
				left.value === 1 &&
				right.type === 'Literal' &&
				typeof right.value === 'number'
			) {
				c.foldedConstants++;
				return right;
			}
			return { ...expr, left, right };
		}
		case 'Logical': {
			const left = optimizeExpr(expr.left, c);
			const right = optimizeExpr(expr.right, c);
			if (left.type === 'Literal') {
				if (expr.op === '&&') {
					c.foldedConstants++;
					return left.value ? right : left;
				}
				if (expr.op === '||') {
					c.foldedConstants++;
					return left.value ? left : right;
				}
				if (expr.op === '??') {
					c.foldedConstants++;
					return left.value !== null && left.value !== undefined ? left : right;
				}
			}
			return { ...expr, left, right };
		}
		case 'Cond': {
			const test = optimizeExpr(expr.test, c);
			if (test.type === 'Literal') {
				c.deadBranchesEliminated++;
				return test.value
					? optimizeExpr(expr.cons, c)
					: optimizeExpr(expr.alt, c);
			}
			return {
				...expr,
				test,
				cons: optimizeExpr(expr.cons, c),
				alt: optimizeExpr(expr.alt, c),
			};
		}
		case 'Assign': {
			const left = optimizeExpr(expr.left, c);
			const right = optimizeExpr(expr.right, c);
			return left === expr.left && right === expr.right
				? expr
				: { ...expr, left, right };
		}
		case 'Update': {
			const arg = optimizeExpr(expr.arg, c);
			return arg === expr.arg ? expr : { ...expr, arg };
		}
		case 'Member': {
			const obj = optimizeExpr(expr.obj, c);
			const prop = optimizeExpr(expr.prop, c);
			return obj === expr.obj && prop === expr.prop
				? expr
				: { ...expr, obj, prop };
		}
		case 'Call': {
			const callee = optimizeExpr(expr.callee, c);
			const rawArgs = expr.args;
			let args: Expr[] | null = null;
			for (let i = 0; i < rawArgs.length; i++) {
				const a = rawArgs[i];
				const opt = optimizeExpr(a, c);
				if (opt !== a) {
					if (args === null) args = rawArgs.slice(0, i);
					args.push(opt);
				} else if (args !== null) {
					args.push(a);
				}
			}
			return callee === expr.callee && args === null
				? expr
				: { ...expr, callee, args: args ?? rawArgs };
		}
		case 'Array': {
			const rawEls = expr.elements;
			let elements: Expr[] | null = null;
			for (let i = 0; i < rawEls.length; i++) {
				const e = rawEls[i];
				const opt = optimizeExpr(e, c);
				if (opt !== e) {
					if (elements === null) elements = rawEls.slice(0, i);
					elements.push(opt);
				} else if (elements !== null) {
					elements.push(e);
				}
			}
			return elements === null ? expr : { ...expr, elements };
		}
		case 'Object': {
			const rawProps = expr.props;
			let props: { key: string; value: Expr }[] | null = null;
			for (let i = 0; i < rawProps.length; i++) {
				const p = rawProps[i];
				const val = optimizeExpr(p.value, c);
				if (val !== p.value) {
					if (props === null) props = rawProps.slice(0, i);
					props.push({ key: p.key, value: val });
				} else if (props !== null) {
					props.push(p);
				}
			}
			return props === null ? expr : { ...expr, props };
		}
		case 'Function': {
			const body = optimizeStmtList(expr.body, c);
			return body === expr.body ? expr : { ...expr, body };
		}
	}
}

function collectDeadVarNames(stmts: Stmt[], out: Set<string>): void {
	for (const s of stmts) {
		switch (s.type) {
			case 'VarDecl':
				if (s.kind === 'var') {
					for (const d of s.decls) out.add(d.name);
				}
				break;
			case 'Block':
				collectDeadVarNames(s.body, out);
				break;
			case 'If':
				collectDeadVarNames([s.cons], out);
				if (s.alt) collectDeadVarNames([s.alt], out);
				break;
			case 'While':
				collectDeadVarNames([s.body], out);
				break;
			case 'For':
				if (s.init && 'decls' in s.init) {
					collectDeadVarNames([s.init as Stmt], out);
				}
				collectDeadVarNames([s.body], out);
				break;
			case 'Try':
				collectDeadVarNames(s.block, out);
				if (s.handlerBody) collectDeadVarNames(s.handlerBody, out);
				if (s.finalizer) collectDeadVarNames(s.finalizer, out);
				break;
			default:
				break;
		}
	}
}

function makeHoistedVarStub(
	dropped: Stmt[],
	line: number,
	col: number,
): Stmt | null {
	const names = new Set<string>();
	collectDeadVarNames(dropped, names);
	if (names.size === 0) return null;
	const decls: Array<{ name: string; init: null }> = [];
	for (const name of names) {
		decls.push({ name, init: null });
	}
	return {
		type: 'VarDecl',
		kind: 'var',
		decls,
		line,
		col,
	};
}

function mergeWithHoistedStub(
	kept: Stmt,
	dropped: Stmt[],
	line: number,
	col: number,
): Stmt {
	const stub = makeHoistedVarStub(dropped, line, col);
	if (!stub) return kept;
	if (kept.type === 'Empty') return stub;
	if (kept.type === 'Block') {
		return { ...kept, body: [stub, ...kept.body] };
	}
	return { type: 'Block', body: [stub, kept], line: kept.line, col: kept.col };
}

function optimizeStmt(stmt: Stmt, c: AOTCounters): Stmt {
	switch (stmt.type) {
		case 'Empty':
		case 'Break':
		case 'Continue':
			return stmt;
		case 'ExprStmt': {
			const opt = optimizeExpr(stmt.expr, c);
			return opt === stmt.expr ? stmt : { ...stmt, expr: opt };
		}
		case 'VarDecl': {
			const rawDecls = stmt.decls;
			let decls: typeof rawDecls | null = null;
			for (let i = 0; i < rawDecls.length; i++) {
				const d = rawDecls[i];
				const init = d.init ? optimizeExpr(d.init, c) : null;
				if (init !== d.init) {
					if (decls === null) decls = rawDecls.slice(0, i);
					decls.push({ name: d.name, init });
				} else if (decls !== null) {
					decls.push(d);
				}
			}
			return decls === null ? stmt : { ...stmt, decls };
		}
		case 'Block': {
			const body = optimizeStmtList(stmt.body, c);
			return body === stmt.body ? stmt : { ...stmt, body };
		}
		case 'If': {
			const test = optimizeExpr(stmt.test, c);
			if (test.type === 'Literal') {
				const dead = test.value ? stmt.alt : stmt.cons;
				if (!dead || !stmtsHaveLexDecl([dead])) {
					c.deadBranchesEliminated++;
					if (test.value) {
						const kept = optimizeStmt(stmt.cons, c);
						return stmt.alt
							? mergeWithHoistedStub(kept, [stmt.alt], stmt.line, stmt.col)
							: kept;
					}
					const kept = stmt.alt
						? optimizeStmt(stmt.alt, c)
						: { type: 'Empty' as const, line: stmt.line, col: stmt.col };
					return mergeWithHoistedStub(kept, [stmt.cons], stmt.line, stmt.col);
				}
			}
			return {
				...stmt,
				test,
				cons: optimizeStmt(stmt.cons, c),
				alt: stmt.alt ? optimizeStmt(stmt.alt, c) : null,
			};
		}
		case 'While': {
			const test = optimizeExpr(stmt.test, c);
			if (
				test.type === 'Literal' &&
				!test.value &&
				!stmtsHaveLexDecl([stmt.body])
			) {
				c.deadBranchesEliminated++;
				return (
					makeHoistedVarStub([stmt.body], stmt.line, stmt.col) ?? {
						type: 'Empty',
						line: stmt.line,
						col: stmt.col,
					}
				);
			}
			return { ...stmt, test, body: optimizeStmt(stmt.body, c) };
		}
		case 'For': {
			const init = stmt.init
				? 'expr' in stmt.init ||
					stmt.init.type === 'VarDecl' ||
					stmt.init.type === 'Empty' ||
					stmt.init.type === 'Block'
					? optimizeStmt(stmt.init as Stmt, c)
					: optimizeExpr(stmt.init as Expr, c)
				: null;
			const test = stmt.test ? optimizeExpr(stmt.test, c) : null;
			if (test && test.type === 'Literal' && !test.value) {
				c.deadBranchesEliminated++;
				const kept: Stmt =
					init && 'type' in init && init.type === 'VarDecl'
						? (init as Stmt)
						: { type: 'Empty', line: stmt.line, col: stmt.col };
				return mergeWithHoistedStub(kept, [stmt.body], stmt.line, stmt.col);
			}
			return {
				...stmt,
				init,
				test,
				update: stmt.update ? optimizeExpr(stmt.update, c) : null,
				body: optimizeStmt(stmt.body, c),
			};
		}
		case 'Return':
			return { ...stmt, arg: stmt.arg ? optimizeExpr(stmt.arg, c) : null };
		case 'Throw':
			return { ...stmt, arg: optimizeExpr(stmt.arg, c) };
		case 'Try':
			return {
				...stmt,
				block: optimizeStmtList(stmt.block, c),
				handlerBody: stmt.handlerBody
					? optimizeStmtList(stmt.handlerBody, c)
					: null,
				finalizer: stmt.finalizer ? optimizeStmtList(stmt.finalizer, c) : null,
			};
		case 'FuncDecl':
			return { ...stmt, body: optimizeStmtList(stmt.body, c) };
	}
}

function optimizeStmtList(list: Stmt[], c: AOTCounters): Stmt[] {
	const out: Stmt[] = [];
	for (let i = 0; i < list.length; i++) {
		const opt = optimizeStmt(list[i], c);
		if (opt.type === 'Empty') continue;
		out.push(opt);
		if (
			opt.type === 'Return' ||
			opt.type === 'Throw' ||
			opt.type === 'Break' ||
			opt.type === 'Continue'
		) {
			if (i + 1 < list.length) {
				// Preserve hoisted function declarations and var names that appear
				// after an abrupt completion; only non-hoisting statements are dead.
				const dropped: Stmt[] = [];
				for (let j = i + 1; j < list.length; j++) {
					const tail = list[j];
					if (tail.type === 'FuncDecl') {
						out.push(optimizeStmt(tail, c));
					} else {
						dropped.push(tail);
						c.deadBranchesEliminated++;
					}
				}
				const stub = makeHoistedVarStub(dropped, opt.line, opt.col);
				if (stub) out.push(stub);
			}
			break;
		}
	}
	return out;
}

// ---- AOT JS Printer (for Tier 2 JIT Promotion with Free Globals Lowered) -----

interface JitScope {
	readonly set: Set<string>;
	readonly parent: JitScope | null;
}

function jitScopeHas(scope: JitScope, name: string): boolean {
	let cur: JitScope | null = scope;
	while (cur !== null) {
		if (cur.set.has(name)) return true;
		cur = cur.parent;
	}
	return false;
}

function joinCommaSpace(arr: readonly string[]): string {
	const len = arr.length;
	if (len === 0) return '';
	if (len === 1) return arr[0];
	let out = arr[0];
	for (let i = 1; i < len; i++) out += ', ' + arr[i];
	return out;
}

function quoteJitStr(s: string): string {
	for (let i = 0; i < s.length; i++) {
		const ch = s.charCodeAt(i);
		if (ch === 34 || ch === 92 || ch < 32 || (ch >= 0xd800 && ch <= 0xdfff)) {
			return JSON.stringify(s);
		}
	}
	return `"${s}"`;
}

function emitJitExpr(expr: Expr, locals: JitScope): string {
	switch (expr.type) {
		case 'Literal': {
			const v = expr.value;
			if (v === undefined) return 'undefined';
			if (typeof v === 'number') {
				if (Object.is(v, -0)) return '(-0)';
				if (Number.isNaN(v)) return 'NaN';
				if (v === Infinity) return 'Infinity';
				if (v === -Infinity) return '(-Infinity)';
				return String(v);
			}
			if (typeof v === 'string') return quoteJitStr(v);
			return JSON.stringify(v);
		}
		case 'Ident':
			if (expr.name === 'this') return 'this';
			return jitScopeHas(locals, expr.name)
				? expr.name
				: `__vdom_env__["${expr.name}"]`;
		case 'Unary':
			return `(${expr.op} ${emitJitExpr(expr.arg, locals)})`;
		case 'Binary':
			return `(${emitJitExpr(expr.left, locals)} ${expr.op} ${emitJitExpr(expr.right, locals)})`;
		case 'Logical':
			return `(${emitJitExpr(expr.left, locals)} ${expr.op} ${emitJitExpr(expr.right, locals)})`;
		case 'Cond':
			return `(${emitJitExpr(expr.test, locals)} ? ${emitJitExpr(expr.cons, locals)} : ${emitJitExpr(expr.alt, locals)})`;
		case 'Assign':
			return `(${emitJitExpr(expr.left, locals)} ${expr.op} ${emitJitExpr(expr.right, locals)})`;
		case 'Update':
			return expr.prefix
				? `(${expr.op}${emitJitExpr(expr.arg, locals)})`
				: `(${emitJitExpr(expr.arg, locals)}${expr.op})`;
		case 'Member':
			return expr.computed
				? `${emitJitExpr(expr.obj, locals)}[${emitJitExpr(expr.prop, locals)}]`
				: `${emitJitExpr(expr.obj, locals)}.${(expr.prop as { value: string }).value}`;
		case 'Call': {
			const args = expr.args;
			let argStr = '';
			if (args.length > 0) {
				argStr = emitJitExpr(args[0], locals);
				for (let i = 1; i < args.length; i++) {
					argStr += ', ' + emitJitExpr(args[i], locals);
				}
			}
			return `${expr.isNew ? 'new ' : ''}${emitJitExpr(expr.callee, locals)}(${argStr})`;
		}
		case 'Array': {
			const els = expr.elements;
			if (els.length === 0) return '[]';
			let elStr = emitJitExpr(els[0], locals);
			for (let i = 1; i < els.length; i++) {
				elStr += ', ' + emitJitExpr(els[i], locals);
			}
			return `[${elStr}]`;
		}
		case 'Object': {
			const props = expr.props;
			if (props.length === 0) return '({})';
			let pStr = `${quoteJitStr(props[0].key)}: ${emitJitExpr(props[0].value, locals)}`;
			for (let i = 1; i < props.length; i++) {
				pStr += `, ${quoteJitStr(props[i].key)}: ${emitJitExpr(props[i].value, locals)}`;
			}
			return `({${pStr}})`;
		}
		case 'Function': {
			const ownSet = new Set<string>();
			if (expr.name) ownSet.add(expr.name);
			for (const p of expr.params) ownSet.add(p);
			collectDeclaredLocals(expr.body, ownSet);
			const innerLocals: JitScope = { set: ownSet, parent: locals };
			if (expr.isArrow) {
				// Preserve non-constructibility for arrows and bound arrows in Tier 2 JIT.
				return `((${joinCommaSpace(expr.params)}) => { ${joinJitStmts(expr.body, innerLocals)} })`;
			}
			return `(function ${expr.name ?? ''}(${joinCommaSpace(expr.params)}) { ${joinJitStmts(expr.body, innerLocals)} })`;
		}
	}
}

function collectDeclaredLocals(stmts: Stmt[], out: Set<string>): void {
	for (const s of stmts) {
		if (s.type === 'VarDecl') {
			for (const d of s.decls) out.add(d.name);
		} else if (s.type === 'FuncDecl') {
			out.add(s.name);
		} else if (s.type === 'Block') {
			collectDeclaredLocals(s.body, out);
		} else if (s.type === 'If') {
			collectDeclaredLocals([s.cons], out);
			if (s.alt) collectDeclaredLocals([s.alt], out);
		} else if (s.type === 'While') {
			collectDeclaredLocals([s.body], out);
		} else if (s.type === 'For') {
			if (s.init && 'decls' in s.init) collectDeclaredLocals([s.init], out);
			collectDeclaredLocals([s.body], out);
		} else if (s.type === 'Try') {
			collectDeclaredLocals(s.block, out);
			if (s.handlerParam) out.add(s.handlerParam);
			if (s.handlerBody) collectDeclaredLocals(s.handlerBody, out);
			if (s.finalizer) collectDeclaredLocals(s.finalizer, out);
		}
	}
}

function emitJitStmt(stmt: Stmt, locals: JitScope, isTopLevel = false): string {
	switch (stmt.type) {
		case 'Empty':
			return ';';
		case 'ExprStmt':
			return `${emitJitExpr(stmt.expr, locals)};`;
		case 'VarDecl': {
			const decls = stmt.decls;
			if (isTopLevel && stmt.kind === 'var') {
				if (decls.length === 0) return '';
				let out = `__vdom_env__["${decls[0].name}"] = ${decls[0].init ? emitJitExpr(decls[0].init, locals) : 'undefined'};`;
				for (let i = 1; i < decls.length; i++) {
					const d = decls[i];
					out += ` __vdom_env__["${d.name}"] = ${d.init ? emitJitExpr(d.init, locals) : 'undefined'};`;
				}
				return out;
			}
			if (decls.length === 0) return `${stmt.kind} ;`;
			let out = decls[0].init
				? `${decls[0].name} = ${emitJitExpr(decls[0].init, locals)}`
				: decls[0].name;
			for (let i = 1; i < decls.length; i++) {
				const d = decls[i];
				out +=
					', ' +
					(d.init ? `${d.name} = ${emitJitExpr(d.init, locals)}` : d.name);
			}
			return `${stmt.kind} ${out};`;
		}
		case 'Block':
			return `{ ${joinJitStmts(stmt.body, locals, isTopLevel)} }`;
		case 'If':
			return `if (${emitJitExpr(stmt.test, locals)}) ${emitJitStmt(stmt.cons, locals, isTopLevel)}${stmt.alt ? ` else ${emitJitStmt(stmt.alt, locals, isTopLevel)}` : ''}`;
		case 'While':
			return `while (${emitJitExpr(stmt.test, locals)}) ${emitJitStmt(stmt.body, locals, isTopLevel)}`;
		case 'For': {
			let innerLocals = locals;
			if (
				stmt.init &&
				stmt.init.type === 'VarDecl' &&
				!(isTopLevel && stmt.init.kind === 'var') &&
				stmt.init.decls.length > 0
			) {
				const innerSet = new Set<string>();
				for (let i = 0; i < stmt.init.decls.length; i++) {
					innerSet.add(stmt.init.decls[i].name);
				}
				innerLocals = { set: innerSet, parent: locals };
			}
			const init = stmt.init
				? stmt.init.type === 'VarDecl'
					? emitJitStmt(stmt.init, locals, isTopLevel).slice(0, -1)
					: emitJitExpr(stmt.init as Expr, locals)
				: '';
			const test = stmt.test ? emitJitExpr(stmt.test, innerLocals) : '';
			const update = stmt.update ? emitJitExpr(stmt.update, innerLocals) : '';
			return `for (${init}; ${test}; ${update}) ${emitJitStmt(stmt.body, innerLocals, isTopLevel)}`;
		}
		case 'Return':
			return stmt.arg ? `return ${emitJitExpr(stmt.arg, locals)};` : 'return;';
		case 'Throw':
			return `throw ${emitJitExpr(stmt.arg, locals)};`;
		case 'Break':
			return 'break;';
		case 'Continue':
			return 'continue;';
		case 'Try': {
			const b = joinJitStmts(stmt.block, locals);
			const h = stmt.handlerBody
				? ` catch ${stmt.handlerParam ? `(${stmt.handlerParam})` : ''} { ${joinJitStmts(stmt.handlerBody, locals)} }`
				: '';
			const f = stmt.finalizer
				? ` finally { ${joinJitStmts(stmt.finalizer, locals)} }`
				: '';
			return `try { ${b} }${h}${f}`;
		}
		case 'FuncDecl': {
			const ownSet = new Set<string>();
			ownSet.add(stmt.name);
			for (const p of stmt.params) ownSet.add(p);
			collectDeclaredLocals(stmt.body, ownSet);
			const inner: JitScope = { set: ownSet, parent: locals };
			if (isTopLevel) {
				return `__vdom_env__["${stmt.name}"] = function ${stmt.name}(${joinCommaSpace(stmt.params)}) { ${joinJitStmts(stmt.body, inner)} };`;
			}
			return `function ${stmt.name}(${joinCommaSpace(stmt.params)}) { ${joinJitStmts(stmt.body, inner)} }`;
		}
	}
}

// ---- Bytecode Compiler (AST -> ESTG v1 Opcodes + Peephole Pass) --------------

export type ConstantValue =
	number | string | boolean | null | undefined | { readonly funcIndex: number };

export interface UpvalueDescriptor {
	readonly isLocal: boolean;
	readonly index: number;
}

export interface FunctionBytecode {
	readonly name: string;
	readonly params: string[];
	readonly locals: string[];
	readonly upvalues: UpvalueDescriptor[];
	readonly freeGlobals: string[];
	readonly constants: ConstantValue[];
	readonly code: Uint8Array;
	readonly icSiteCount: number;
	readonly sourceMap: Array<[number, number, number]>;
	readonly jitSource: string;
}

export interface CompiledBytecodeModule {
	readonly filename: string;
	readonly sourceHash: Uint8Array;
	readonly sourceByteLen?: number;
	readonly functions: FunctionBytecode[];
	readonly aot: AOTOptimizationStats;
	readonly v8CachedData?: Uint8Array;
	readonly trustedSource?: string;
}

interface LoopContext {
	readonly continueTarget: number;
	readonly breakPatches: number[];
	readonly continuePatches: number[];
	readonly tryDepth: number;
	readonly finallyDepth: number;
}

const BINARY_OP_MAP: Record<string, number> = {
	'+': OP.ADD,
	'-': OP.SUB,
	'*': OP.MUL,
	'/': OP.DIV,
	'%': OP.MOD,
	'**': OP.POW,
	'&': OP.BIT_AND,
	'|': OP.BIT_OR,
	'^': OP.BIT_XOR,
	'<<': OP.SHL,
	'>>': OP.SHR,
	'>>>': OP.USHR,
	'==': OP.EQ,
	'!=': OP.NEQ,
	'===': OP.STRICT_EQ,
	'!==': OP.STRICT_NEQ,
	'<': OP.LT,
	'<=': OP.LTE,
	'>': OP.GT,
	'>=': OP.GTE,
	in: OP.IN,
	instanceof: OP.INSTANCEOF,
};

function joinJitStmts(
	stmts: Stmt[],
	locals: JitScope,
	isTopLevel = false,
): string {
	const len = stmts.length;
	if (len === 0) return '';
	let out = emitJitStmt(stmts[0], locals, isTopLevel);
	for (let i = 1; i < len; i++) {
		out += ' ' + emitJitStmt(stmts[i], locals, isTopLevel);
	}
	return out;
}

const COMPILER_MAP_THRESHOLD = 32;

class FnCompiler {
	readonly locals: string[] = [];
	readonly upvalues: UpvalueDescriptor[] = [];
	readonly freeGlobals: string[] = [];
	readonly constants: ConstantValue[] = [];
	readonly bytes: number[] = [];
	readonly sourceMap: Array<[number, number, number]> = [];
	icSiteCount = 0;
	private localMap: Map<string, number> | null = null;
	private globalMap: Map<string, number> | null = null;
	private constMap: Map<ConstantValue, number> | null = null;
	private upvalueMap: Map<number, number> | null = null;
	private constLocals: Set<string> | null = null;
	private negZeroConstIdx = -1;
	private readonly loops: LoopContext[] = [];
	private tryDepth = 0;
	private finallyDepth = 0;

	constructor(
		readonly name: string,
		readonly params: string[],
		readonly parent: FnCompiler | null,
		readonly moduleFns: FunctionBytecode[],
		readonly isTopLevel: boolean,
		readonly selfBinding: {
			name: string;
			parentLocalIdx: number;
		} | null = null,
	) {
		for (const p of params) this.locals.push(p);
	}

	private addConst(val: ConstantValue): number {
		const consts = this.constants;
		const len = consts.length;
		if (this.constMap !== null) {
			if (typeof val === 'number' && val === 0 && 1 / val < 0) {
				if (this.negZeroConstIdx !== -1) return this.negZeroConstIdx;
				consts.push(val);
				this.negZeroConstIdx = len;
				return len;
			}
			if (typeof val !== 'object' || val === null) {
				const existing = this.constMap.get(val);
				if (existing !== undefined) return existing;
				consts.push(val);
				this.constMap.set(val, len);
				return len;
			}
			consts.push(val);
			return len;
		}
		for (let i = 0; i < len; i++) {
			if (Object.is(consts[i], val)) return i;
		}
		consts.push(val);
		if (consts.length >= COMPILER_MAP_THRESHOLD) {
			// Lazily promote to Map once large to avoid O(N^2) scans without
			// paying Map allocation cost on small functions.
			const map = new Map<ConstantValue, number>();
			for (let i = 0; i < consts.length; i++) {
				const c = consts[i];
				if (typeof c === 'number' && c === 0 && 1 / c < 0) {
					this.negZeroConstIdx = i;
				} else if (typeof c !== 'object' || c === null) {
					map.set(c, i);
				}
			}
			this.constMap = map;
		}
		return len;
	}

	private addGlobal(name: string): number {
		const globals = this.freeGlobals;
		if (this.globalMap !== null) {
			const existing = this.globalMap.get(name);
			if (existing !== undefined) return existing;
			const idx = globals.length;
			globals.push(name);
			this.globalMap.set(name, idx);
			return idx;
		}
		const idx = globals.indexOf(name);
		if (idx !== -1) return idx;
		const next = globals.length;
		globals.push(name);
		if (globals.length >= COMPILER_MAP_THRESHOLD) {
			const map = new Map<string, number>();
			for (let i = 0; i < globals.length; i++) map.set(globals[i], i);
			this.globalMap = map;
		}
		return next;
	}

	private resolveLocal(name: string): number {
		if (this.localMap !== null) {
			const existing = this.localMap.get(name);
			return existing !== undefined ? existing : -1;
		}
		return this.locals.indexOf(name);
	}

	private resolveUpvalue(name: string): number {
		if (this.selfBinding && this.selfBinding.name === name) {
			return this.addUpvalue(true, this.selfBinding.parentLocalIdx);
		}
		if (!this.parent) return -1;
		const localIdx = this.parent.resolveLocal(name);
		if (localIdx !== -1) {
			return this.addUpvalue(true, localIdx);
		}
		const parentUp = this.parent.resolveUpvalue(name);
		if (parentUp !== -1) {
			return this.addUpvalue(false, parentUp);
		}
		return -1;
	}

	private addUpvalue(isLocal: boolean, index: number): number {
		const ups = this.upvalues;
		const key = index * 2 + (isLocal ? 1 : 0);
		if (this.upvalueMap !== null) {
			const existing = this.upvalueMap.get(key);
			if (existing !== undefined) return existing;
			const next = ups.length;
			ups.push({ isLocal, index });
			this.upvalueMap.set(key, next);
			return next;
		}
		for (let i = 0; i < ups.length; i++) {
			if (ups[i].isLocal === isLocal && ups[i].index === index) {
				return i;
			}
		}
		const next = ups.length;
		ups.push({ isLocal, index });
		if (ups.length >= COMPILER_MAP_THRESHOLD) {
			const map = new Map<number, number>();
			for (let i = 0; i < ups.length; i++) {
				map.set(ups[i].index * 2 + (ups[i].isLocal ? 1 : 0), i);
			}
			this.upvalueMap = map;
		}
		return next;
	}

	private emit(op: number, line = 0, col = 0): void {
		if (line > 0) this.sourceMap.push([this.bytes.length, line, col]);
		this.bytes.push(op & 0xff);
	}

	private emitU16(v: number): void {
		this.bytes.push(v & 0xff, (v >>> 8) & 0xff);
	}

	private emitI32Placeholder(): number {
		const pos = this.bytes.length;
		this.bytes.push(0, 0, 0, 0);
		return pos;
	}

	private patchI32(pos: number, target: number): void {
		this.bytes[pos] = target & 0xff;
		this.bytes[pos + 1] = (target >>> 8) & 0xff;
		this.bytes[pos + 2] = (target >>> 16) & 0xff;
		this.bytes[pos + 3] = (target >>> 24) & 0xff;
	}

	private declareLocal(name: string): number {
		const locals = this.locals;
		if (this.localMap !== null) {
			const existing = this.localMap.get(name);
			if (existing !== undefined) return existing;
			const idx = locals.length;
			locals.push(name);
			this.localMap.set(name, idx);
			return idx;
		}
		const existing = locals.indexOf(name);
		if (existing !== -1) return existing;
		const next = locals.length;
		locals.push(name);
		if (locals.length >= COMPILER_MAP_THRESHOLD) {
			const map = new Map<string, number>();
			for (let i = 0; i < locals.length; i++) map.set(locals[i], i);
			this.localMap = map;
		}
		return next;
	}

	private resolveSelfBinding(name: string): boolean {
		// Named function expression self-binding is immutable (ECMA-262 15.2.5)
		// unless shadowed by a local or an intervening closure binding.
		if (this.resolveLocal(name) !== -1) return false;
		if (this.selfBinding && this.selfBinding.name === name) return true;
		if (!this.parent) return false;
		return this.parent.resolveSelfBinding(name);
	}

	private isConstInAncestors(name: string): boolean {
		let cur = this.parent;
		while (cur) {
			if (cur.resolveLocal(name) !== -1) {
				return Boolean(cur.constLocals?.has(name));
			}
			cur = cur.parent;
		}
		return false;
	}

	private emitConstAssignError(line: number, col: number): void {
		// Emit `throw new TypeError("Assignment to constant variable.")` so runtime
		// catch blocks observe a real TypeError matching native V8.
		this.emit(OP.POP);
		const typeErrIdx = this.addGlobal('TypeError');
		this.emit(OP.LOAD_GLOBAL, line, col);
		this.emitU16(typeErrIdx);
		const msgIdx = this.addConst('Assignment to constant variable.');
		this.emit(OP.PUSH_CONST, line, col);
		this.emitU16(msgIdx);
		this.emit(OP.CONSTRUCT, line, col);
		this.emitU16(1);
		this.emit(OP.THROW, line, col);
	}

	private collectHoistedVars(stmts: Stmt[]): void {
		for (const s of stmts) {
			switch (s.type) {
				case 'VarDecl':
					if (s.kind === 'var') {
						for (const d of s.decls) {
							if (this.isTopLevel) this.addGlobal(d.name);
							else this.declareLocal(d.name);
						}
					}
					break;
				case 'Block':
					this.collectHoistedVars(s.body);
					break;
				case 'If':
					this.collectHoistedVars([s.cons]);
					if (s.alt) this.collectHoistedVars([s.alt]);
					break;
				case 'While':
					this.collectHoistedVars([s.body]);
					break;
				case 'For':
					if (s.init && 'decls' in s.init) {
						this.collectHoistedVars([s.init as Stmt]);
					}
					this.collectHoistedVars([s.body]);
					break;
				case 'Try':
					this.collectHoistedVars(s.block);
					if (s.handlerBody) this.collectHoistedVars(s.handlerBody);
					if (s.finalizer) this.collectHoistedVars(s.finalizer);
					break;
				default:
					break;
			}
		}
	}

	compileBody(stmts: Stmt[]): void {
		if (stmtsHaveTdzRef(stmts)) {
			throw new SyntaxError('TDZ let/const reference uses native backend');
		}
		// Pass 1: pre-declare all var bindings, direct let/const bindings, and
		// hoisted function declarations so mutually recursive functions and closures
		// referencing later bindings capture locals/upvalues instead of globals.
		this.collectHoistedVars(stmts);
		for (const s of stmts) {
			if (s.type === 'FuncDecl') {
				if (this.isTopLevel) this.addGlobal(s.name);
				else this.declareLocal(s.name);
			}
		}
		for (const s of stmts) {
			if (s.type === 'VarDecl' && s.kind !== 'var') {
				for (const d of s.decls) {
					// Duplicate lexical declarations and collisions with var/param/func
					// bindings are early SyntaxErrors (ECMA-262 14.3.1.1 / 15.2.1).
					if (
						this.resolveLocal(d.name) !== -1 ||
						(this.isTopLevel && this.freeGlobals.indexOf(d.name) !== -1)
					) {
						throw new SyntaxError(
							`Identifier '${d.name}' has already been declared`,
						);
					}
					this.declareLocal(d.name);
					if (s.kind === 'const') {
						if (!this.constLocals) this.constLocals = new Set();
						this.constLocals.add(d.name);
					}
				}
			}
		}

		// Pass 2: compile and store hoisted function declarations.
		for (const s of stmts) {
			if (s.type === 'FuncDecl') {
				if (this.isTopLevel) {
					const gIdx = this.addGlobal(s.name);
					this.compileFunctionExpr(s.name, s.params, s.body, s.line, s.col);
					this.emit(OP.STORE_GLOBAL, s.line, s.col);
					this.emitU16(gIdx);
					this.emit(OP.POP);
				} else {
					const lIdx = this.declareLocal(s.name);
					this.compileFunctionExpr(s.name, s.params, s.body, s.line, s.col);
					this.emit(OP.STORE_LOCAL, s.line, s.col);
					this.emitU16(lIdx);
					this.emit(OP.POP);
				}
			}
		}

		for (let i = 0; i < stmts.length; i++) {
			const s = stmts[i];
			if (s.type === 'FuncDecl') continue;
			const isLastTop = this.isTopLevel && i === stmts.length - 1;
			if (isLastTop && s.type === 'ExprStmt') {
				this.compileExpr(s.expr);
				this.emit(OP.RETURN, s.line, s.col);
				return;
			}
			if (isLastTop && s.type === 'Try') {
				throw new SyntaxError('top-level try completion uses native backend');
			}
			this.compileStmt(s);
		}
		this.emit(OP.PUSH_UNDEF);
		this.emit(OP.RETURN);
	}

	private checkBlockLexical(stmts: Stmt[]): void {
		// ECMA-262 14.2 / 14.15: block/try/catch/finally let/const that duplicate,
		// shadow an outer binding, or are read before init require a block lexical
		// environment or early SyntaxError; bail to native evaluation.
		if (stmtsHaveTdzRef(stmts)) {
			throw new SyntaxError('TDZ let/const reference uses native backend');
		}
		let seen: Set<string> | null = null;
		for (const s of stmts) {
			if (s.type === 'VarDecl' && s.kind !== 'var') {
				for (const d of s.decls) {
					if (
						seen?.has(d.name) ||
						this.resolveLocal(d.name) !== -1 ||
						this.resolveUpvalue(d.name) !== -1 ||
						(this.isTopLevel && this.freeGlobals.indexOf(d.name) !== -1)
					) {
						throw new SyntaxError(
							'shadowed or duplicate block let/const uses native backend',
						);
					}
					if (!seen) seen = new Set();
					seen.add(d.name);
				}
			}
		}
	}

	private compileStmt(stmt: Stmt): void {
		switch (stmt.type) {
			case 'Empty':
				return;
			case 'FuncDecl':
				if (this.isTopLevel) {
					const gIdx = this.addGlobal(stmt.name);
					this.compileFunctionExpr(
						stmt.name,
						stmt.params,
						stmt.body,
						stmt.line,
						stmt.col,
					);
					this.emit(OP.STORE_GLOBAL, stmt.line, stmt.col);
					this.emitU16(gIdx);
					this.emit(OP.POP);
				} else {
					const lIdx = this.declareLocal(stmt.name);
					this.compileFunctionExpr(
						stmt.name,
						stmt.params,
						stmt.body,
						stmt.line,
						stmt.col,
					);
					this.emit(OP.STORE_LOCAL, stmt.line, stmt.col);
					this.emitU16(lIdx);
					this.emit(OP.POP);
				}
				return;
			case 'ExprStmt':
				this.compileExpr(stmt.expr);
				this.emit(OP.POP);
				return;
			case 'VarDecl':
				for (const d of stmt.decls) {
					if (this.isTopLevel && stmt.kind === 'var') {
						const gIdx = this.addGlobal(d.name);
						if (!d.init) continue;
						if (d.init.type === 'Function' && d.init.name === null) {
							this.compileFunctionExpr(
								d.name,
								d.init.params,
								d.init.body,
								d.init.line,
								d.init.col,
								false,
								Boolean(d.init.isArrow),
							);
						} else {
							this.compileExpr(d.init);
						}
						this.emit(OP.STORE_GLOBAL, stmt.line, stmt.col);
						this.emitU16(gIdx);
						this.emit(OP.POP);
					} else {
						const lIdx = this.declareLocal(d.name);
						if (stmt.kind === 'const') {
							if (!this.constLocals) this.constLocals = new Set();
							this.constLocals.add(d.name);
						}
						if (stmt.kind === 'var' && !d.init) continue;
						if (d.init) {
							if (d.init.type === 'Function' && d.init.name === null) {
								this.compileFunctionExpr(
									d.name,
									d.init.params,
									d.init.body,
									d.init.line,
									d.init.col,
									false,
									Boolean(d.init.isArrow),
								);
							} else {
								this.compileExpr(d.init);
							}
						} else {
							this.emit(OP.PUSH_UNDEF);
						}
						this.emit(OP.STORE_LOCAL, stmt.line, stmt.col);
						this.emitU16(lIdx);
						this.emit(OP.POP);
					}
				}
				return;
			case 'Block':
				this.checkBlockLexical(stmt.body);
				for (const s of stmt.body) this.compileStmt(s);
				return;
			case 'If': {
				this.compileExpr(stmt.test);
				this.emit(OP.JUMP_IF_FALSE, stmt.line, stmt.col);
				const elseJump = this.emitI32Placeholder();
				this.compileStmt(stmt.cons);
				if (stmt.alt) {
					this.emit(OP.JUMP);
					const endJump = this.emitI32Placeholder();
					this.patchI32(elseJump, this.bytes.length);
					this.compileStmt(stmt.alt);
					this.patchI32(endJump, this.bytes.length);
				} else {
					this.patchI32(elseJump, this.bytes.length);
				}
				return;
			}
			case 'While': {
				const start = this.bytes.length;
				const loopCtx: LoopContext = {
					continueTarget: start,
					breakPatches: [],
					continuePatches: [],
					tryDepth: this.tryDepth,
					finallyDepth: this.finallyDepth,
				};
				this.loops.push(loopCtx);
				this.compileExpr(stmt.test);
				this.emit(OP.JUMP_IF_FALSE, stmt.line, stmt.col);
				const exitJump = this.emitI32Placeholder();
				this.compileStmt(stmt.body);
				this.emit(OP.LOOP_BACKEDGE, stmt.line, stmt.col);
				const back = this.emitI32Placeholder();
				this.patchI32(back, start);
				const after = this.bytes.length;
				this.patchI32(exitJump, after);
				for (const p of loopCtx.breakPatches) this.patchI32(p, after);
				for (const p of loopCtx.continuePatches) this.patchI32(p, start);
				this.loops.pop();
				return;
			}
			case 'For': {
				// ECMA-262 14.7.4.2: per-iteration lexical bindings for for(let/const ...)
				// with closures inside the loop require a fresh environment per iteration;
				// bail to native evaluation while keeping closure-free loops on the VM.
				if (
					stmt.init &&
					'kind' in stmt.init &&
					(stmt.init.kind === 'let' || stmt.init.kind === 'const') &&
					(stmtContainsFunction(stmt.init as Stmt) ||
						stmtContainsFunction(stmt.body) ||
						(stmt.test !== null && exprContainsFunction(stmt.test)) ||
						(stmt.update !== null && exprContainsFunction(stmt.update)))
				) {
					throw new SyntaxError(
						'for-let/const with closure uses native backend',
					);
				}
				if (stmt.init) {
					if (
						'decls' in stmt.init ||
						stmt.init.type === 'Empty' ||
						stmt.init.type === 'Block'
					) {
						this.compileStmt(stmt.init as Stmt);
					} else {
						this.compileExpr(stmt.init as Expr);
						this.emit(OP.POP);
					}
				}
				const testPos = this.bytes.length;
				const loopCtx: LoopContext = {
					continueTarget: testPos,
					breakPatches: [],
					continuePatches: [],
					tryDepth: this.tryDepth,
					finallyDepth: this.finallyDepth,
				};
				this.loops.push(loopCtx);
				let exitJump = -1;
				if (stmt.test) {
					this.compileExpr(stmt.test);
					this.emit(OP.JUMP_IF_FALSE, stmt.line, stmt.col);
					exitJump = this.emitI32Placeholder();
				}
				this.compileStmt(stmt.body);
				const updatePos = this.bytes.length;
				if (stmt.update) {
					this.compileExpr(stmt.update);
					this.emit(OP.POP);
				}
				this.emit(OP.LOOP_BACKEDGE, stmt.line, stmt.col);
				const back = this.emitI32Placeholder();
				this.patchI32(back, testPos);
				const after = this.bytes.length;
				if (exitJump !== -1) this.patchI32(exitJump, after);
				for (const p of loopCtx.breakPatches) this.patchI32(p, after);
				for (const p of loopCtx.continuePatches) this.patchI32(p, updatePos);
				this.loops.pop();
				return;
			}
			case 'Break': {
				const loop = this.loops[this.loops.length - 1];
				if (!loop) throw new SyntaxError('Illegal break statement');
				if (
					this.tryDepth !== loop.tryDepth ||
					this.finallyDepth !== loop.finallyDepth
				) {
					throw new SyntaxError('Unsupported break across try/finally');
				}
				this.emit(OP.JUMP, stmt.line, stmt.col);
				loop.breakPatches.push(this.emitI32Placeholder());
				return;
			}
			case 'Continue': {
				const loop = this.loops[this.loops.length - 1];
				if (!loop) throw new SyntaxError('Illegal continue statement');
				if (
					this.tryDepth !== loop.tryDepth ||
					this.finallyDepth !== loop.finallyDepth
				) {
					throw new SyntaxError('Unsupported continue across try/finally');
				}
				this.emit(OP.JUMP, stmt.line, stmt.col);
				loop.continuePatches.push(this.emitI32Placeholder());
				return;
			}
			case 'Return':
				if (stmt.arg) this.compileExpr(stmt.arg);
				else this.emit(OP.PUSH_UNDEF);
				this.emit(OP.RETURN, stmt.line, stmt.col);
				return;
			case 'Throw':
				this.compileExpr(stmt.arg);
				this.emit(OP.THROW, stmt.line, stmt.col);
				return;
			case 'Try': {
				this.checkBlockLexical(stmt.block);
				if (stmt.handlerBody !== null) this.checkBlockLexical(stmt.handlerBody);
				if (stmt.finalizer !== null) this.checkBlockLexical(stmt.finalizer);
				let finallyPatch = -1;
				if (stmt.finalizer) {
					this.emit(OP.FINALLY_ENTER, stmt.line, stmt.col);
					finallyPatch = this.emitI32Placeholder();
					this.finallyDepth++;
				}
				if (stmt.handlerBody) {
					this.emit(OP.TRY_ENTER, stmt.line, stmt.col);
					const catchPatch = this.emitI32Placeholder();
					this.tryDepth++;
					for (const s of stmt.block) this.compileStmt(s);
					this.tryDepth--;
					this.emit(OP.TRY_EXIT);
					this.emit(OP.JUMP);
					const afterCatch = this.emitI32Placeholder();
					this.patchI32(catchPatch, this.bytes.length);
					if (stmt.handlerParam) {
						// Avoid overwriting an outer local/upvalue/global with the same name
						// as the catch binding (ECMA-262 14.15.3).
						if (
							this.resolveLocal(stmt.handlerParam) !== -1 ||
							this.resolveUpvalue(stmt.handlerParam) !== -1 ||
							(this.isTopLevel &&
								this.freeGlobals.indexOf(stmt.handlerParam) !== -1)
						) {
							throw new SyntaxError(
								'shadowed catch binding uses native backend',
							);
						}
						const lIdx = this.declareLocal(stmt.handlerParam);
						this.emit(OP.STORE_LOCAL);
						this.emitU16(lIdx);
					}
					this.emit(OP.POP);
					for (const s of stmt.handlerBody) this.compileStmt(s);
					this.patchI32(afterCatch, this.bytes.length);
				} else {
					for (const s of stmt.block) this.compileStmt(s);
				}
				if (stmt.finalizer) {
					this.finallyDepth--;
					this.emit(OP.FINALLY_EXIT);
					this.patchI32(finallyPatch, this.bytes.length);
					for (const s of stmt.finalizer) this.compileStmt(s);
					this.emit(OP.FINALLY_END);
				}
				return;
			}
		}
	}

	private compileFunctionExpr(
		name: string | null,
		params: string[],
		body: Stmt[],
		line: number,
		col: number,
		bindSelf = false,
		isArrow = false,
	): void {
		const fnIdx = this.moduleFns.length;
		// Reserve slot before compiling nested functions
		this.moduleFns.push(null as unknown as FunctionBytecode);
		const selfLocalIdx =
			bindSelf && name !== null
				? this.declareLocal(`\0fn_${fnIdx}_${name}`)
				: -1;
		const selfBinding =
			selfLocalIdx !== -1 && name !== null
				? { name, parentLocalIdx: selfLocalIdx }
				: null;
		// 1-char tag prefix ('A' arrow / 'F' regular) keeps FunctionBytecode.name
		// collision-free for arbitrary object keys like '<arrow>:foo' or '<anonymous>'
		// while staying ESTG v1 wire-compatible.
		const storedName = `${isArrow ? 'A' : 'F'}${name ?? ''}`;
		const child = new FnCompiler(
			storedName,
			params,
			this,
			this.moduleFns,
			false,
			selfBinding,
		);
		child.compileBody(body);
		const localSet = new Set<string>(params);
		collectDeclaredLocals(body, localSet);
		const jitBody = joinJitStmts(body, { set: localSet, parent: null });
		const jitFnName = bindSelf && name !== null ? name : '';
		const jitSource = isArrow
			? `return (${joinCommaSpace(params)}) => { ${jitBody} };`
			: `return function ${jitFnName}(${joinCommaSpace(params)}) { ${jitBody} };`;
		this.moduleFns[fnIdx] = {
			name: child.name,
			params: child.params,
			locals: child.locals,
			upvalues: child.upvalues,
			freeGlobals: child.freeGlobals,
			constants: child.constants,
			code: new Uint8Array(child.bytes),
			icSiteCount: child.icSiteCount,
			sourceMap: child.sourceMap,
			jitSource,
		};
		const cIdx = this.addConst({ funcIndex: fnIdx });
		this.emit(OP.MAKE_CLOSURE, line, col);
		this.emitU16(cIdx);
		if (selfLocalIdx !== -1) {
			// Store without popping so the closure remains on the stack while
			// its own upvalue cell references itself for recursion.
			this.emit(OP.STORE_LOCAL, line, col);
			this.emitU16(selfLocalIdx);
		}
	}

	private compileExpr(expr: Expr): void {
		switch (expr.type) {
			case 'Literal':
				if (expr.value === undefined)
					this.emit(OP.PUSH_UNDEF, expr.line, expr.col);
				else if (expr.value === null)
					this.emit(OP.PUSH_NULL, expr.line, expr.col);
				else if (expr.value === true)
					this.emit(OP.PUSH_TRUE, expr.line, expr.col);
				else if (expr.value === false)
					this.emit(OP.PUSH_FALSE, expr.line, expr.col);
				else {
					const idx = this.addConst(expr.value);
					this.emit(OP.PUSH_CONST, expr.line, expr.col);
					this.emitU16(idx);
				}
				return;
			case 'Ident': {
				if (expr.name === 'this') {
					this.emit(OP.LOAD_THIS, expr.line, expr.col);
					return;
				}
				const lIdx = this.resolveLocal(expr.name);
				if (lIdx !== -1) {
					this.emit(OP.LOAD_LOCAL, expr.line, expr.col);
					this.emitU16(lIdx);
					return;
				}
				const uIdx = this.resolveUpvalue(expr.name);
				if (uIdx !== -1) {
					this.emit(OP.LOAD_UPVALUE, expr.line, expr.col);
					this.emitU16(uIdx);
					return;
				}
				if (!this.isTopLevel && expr.name === 'arguments') {
					// BytecodeEngine frames do not materialize an arguments object; bail to
					// native evaluation whenever a function reads an unshadowed arguments.
					throw new SyntaxError('arguments uses native backend');
				}
				const gIdx = this.addGlobal(expr.name);
				this.emit(OP.LOAD_GLOBAL, expr.line, expr.col);
				this.emitU16(gIdx);
				return;
			}
			case 'Unary':
				this.compileExpr(expr.arg);
				if (expr.op === '-') this.emit(OP.NEG, expr.line, expr.col);
				else if (expr.op === '+') this.emit(OP.POS, expr.line, expr.col);
				else if (expr.op === '!') this.emit(OP.NOT, expr.line, expr.col);
				else if (expr.op === '~') this.emit(OP.BIT_NOT, expr.line, expr.col);
				else if (expr.op === 'typeof')
					this.emit(OP.TYPEOF, expr.line, expr.col);
				else if (expr.op === 'void') {
					this.emit(OP.POP);
					this.emit(OP.PUSH_UNDEF);
				}
				return;
			case 'Binary': {
				this.compileExpr(expr.left);
				this.compileExpr(expr.right);
				this.emit(BINARY_OP_MAP[expr.op], expr.line, expr.col);
				return;
			}
			case 'Logical': {
				this.compileExpr(expr.left);
				this.emit(OP.DUP);
				if (expr.op === '&&') {
					this.emit(OP.JUMP_IF_FALSE, expr.line, expr.col);
				} else if (expr.op === '??') {
					this.emit(OP.JUMP_IF_NOT_NULLISH, expr.line, expr.col);
				} else {
					this.emit(OP.JUMP_IF_TRUE, expr.line, expr.col);
				}
				const endPatch = this.emitI32Placeholder();
				this.emit(OP.POP);
				this.compileExpr(expr.right);
				this.patchI32(endPatch, this.bytes.length);
				return;
			}
			case 'Cond': {
				this.compileExpr(expr.test);
				this.emit(OP.JUMP_IF_FALSE, expr.line, expr.col);
				const altPatch = this.emitI32Placeholder();
				this.compileExpr(expr.cons);
				this.emit(OP.JUMP);
				const endPatch = this.emitI32Placeholder();
				this.patchI32(altPatch, this.bytes.length);
				this.compileExpr(expr.alt);
				this.patchI32(endPatch, this.bytes.length);
				return;
			}
			case 'Assign': {
				const emitStore = (target: Expr): void => {
					if (target.type === 'Ident') {
						const lIdx = this.resolveLocal(target.name);
						if (lIdx !== -1) {
							if (this.constLocals?.has(target.name)) {
								// ECMA-262 13.15.2: assigning to a const binding throws TypeError at runtime.
								this.emitConstAssignError(expr.line, expr.col);
								return;
							}
							this.emit(OP.STORE_LOCAL, expr.line, expr.col);
							this.emitU16(lIdx);
							return;
						}
						if (this.resolveSelfBinding(target.name)) {
							return;
						}
						const uIdx = this.resolveUpvalue(target.name);
						if (uIdx !== -1) {
							if (this.isConstInAncestors(target.name)) {
								this.emitConstAssignError(expr.line, expr.col);
								return;
							}
							this.emit(OP.STORE_UPVALUE, expr.line, expr.col);
							this.emitU16(uIdx);
							return;
						}
						const gIdx = this.addGlobal(target.name);
						this.emit(OP.STORE_GLOBAL, expr.line, expr.col);
						this.emitU16(gIdx);
						return;
					}
					throw new SyntaxError('Unsupported assignment target');
				};

				if (expr.left.type === 'Member') {
					const compoundOp =
						expr.op === '+='
							? OP.ADD
							: expr.op === '-='
								? OP.SUB
								: expr.op === '*='
									? OP.MUL
									: expr.op === '/='
										? OP.DIV
										: OP.MOD;
					if (expr.left.computed) {
						if (expr.op === '=') {
							this.compileExpr(expr.left.obj);
							this.compileExpr(expr.left.prop);
							this.compileExpr(expr.right);
						} else {
							// Evaluate obj and key exactly once (ECMA-262 13.15.2) via hidden
							// locals so side-effecting expressions like getO()[getK()] += 2
							// do not re-run.
							const tag = this.bytes.length;
							const tmpObj = this.declareLocal(`\0ao_${tag}`);
							const tmpKey = this.declareLocal(`\0ak_${tag}`);
							this.compileExpr(expr.left.obj);
							this.emit(OP.STORE_LOCAL);
							this.emitU16(tmpObj);
							this.compileExpr(expr.left.prop);
							this.emit(OP.STORE_LOCAL);
							this.emitU16(tmpKey);
							this.emit(OP.LOAD_LOCAL);
							this.emitU16(tmpObj);
							this.emit(OP.LOAD_LOCAL);
							this.emitU16(tmpKey);
							this.emit(OP.GET_ELEM, expr.line, expr.col);
							this.compileExpr(expr.right);
							this.emit(compoundOp);
						}
						this.emit(OP.SET_ELEM, expr.line, expr.col);
					} else {
						const propName = (expr.left.prop as { value: string }).value;
						const cIdx = this.addConst(propName);
						this.compileExpr(expr.left.obj);
						if (expr.op === '=') {
							this.compileExpr(expr.right);
						} else {
							// Reuse the evaluated receiver via DUP so getO().p += 2 evaluates
							// getO() exactly once (ECMA-262 13.15.2).
							this.emit(OP.DUP);
							const icSlot = this.icSiteCount++;
							this.emit(OP.GET_PROP_IC, expr.line, expr.col);
							this.emitU16(cIdx);
							this.emitU16(icSlot);
							this.compileExpr(expr.right);
							this.emit(compoundOp);
						}
						this.emit(OP.SET_PROP, expr.line, expr.col);
						this.emitU16(cIdx);
					}
					return;
				}
				if (expr.op === '=') {
					this.compileExpr(expr.right);
				} else {
					this.compileExpr(expr.left);
					this.compileExpr(expr.right);
					this.emit(
						expr.op === '+='
							? OP.ADD
							: expr.op === '-='
								? OP.SUB
								: expr.op === '*='
									? OP.MUL
									: expr.op === '/='
										? OP.DIV
										: OP.MOD,
					);
				}
				emitStore(expr.left);
				return;
			}
			case 'Update': {
				if (expr.arg.type !== 'Ident')
					throw new SyntaxError('Unsupported update target');
				this.compileExpr(expr.arg);
				// ECMA-262 13.4.4/13.4.5: coerce operand to numeric before +/- 1 and
				// before returning the old value for postfix updates.
				this.emit(OP.POS, expr.line, expr.col);
				if (!expr.prefix) this.emit(OP.DUP);
				const oneIdx = this.addConst(1);
				this.emit(OP.PUSH_CONST);
				this.emitU16(oneIdx);
				this.emit(expr.op === '++' ? OP.ADD : OP.SUB, expr.line, expr.col);
				const lIdx = this.resolveLocal(expr.arg.name);
				if (lIdx !== -1) {
					if (this.constLocals?.has(expr.arg.name)) {
						this.emitConstAssignError(expr.line, expr.col);
						if (!expr.prefix) this.emit(OP.POP);
						return;
					}
					this.emit(OP.STORE_LOCAL);
					this.emitU16(lIdx);
				} else if (!this.resolveSelfBinding(expr.arg.name)) {
					const uIdx = this.resolveUpvalue(expr.arg.name);
					if (uIdx !== -1) {
						if (this.isConstInAncestors(expr.arg.name)) {
							this.emitConstAssignError(expr.line, expr.col);
							if (!expr.prefix) this.emit(OP.POP);
							return;
						}
						this.emit(OP.STORE_UPVALUE);
						this.emitU16(uIdx);
					} else {
						const gIdx = this.addGlobal(expr.arg.name);
						this.emit(OP.STORE_GLOBAL);
						this.emitU16(gIdx);
					}
				}
				if (!expr.prefix) this.emit(OP.POP);
				return;
			}
			case 'Member': {
				this.compileExpr(expr.obj);
				if (expr.computed) {
					this.compileExpr(expr.prop);
					this.emit(OP.GET_ELEM, expr.line, expr.col);
				} else {
					const propName = (expr.prop as { value: string }).value;
					const cIdx = this.addConst(propName);
					const icSlot = this.icSiteCount++;
					this.emit(OP.GET_PROP_IC, expr.line, expr.col);
					this.emitU16(cIdx);
					this.emitU16(icSlot);
				}
				return;
			}
			case 'Call': {
				if (
					!expr.isNew &&
					expr.callee.type === 'Ident' &&
					expr.callee.name === 'eval' &&
					this.resolveLocal('eval') === -1 &&
					this.resolveUpvalue('eval') === -1
				) {
					// Direct eval reads the caller's lexical scope (ECMA-262 13.3.6.1).
					throw new SyntaxError('direct eval uses native backend');
				}
				if (!expr.isNew && expr.callee.type === 'Member') {
					if (!expr.callee.computed) {
						this.compileExpr(expr.callee.obj);
						const propName = (expr.callee.prop as { value: string }).value;
						const cIdx = this.addConst(propName);
						const icSlot = this.icSiteCount++;
						for (const a of expr.args) this.compileExpr(a);
						this.emit(OP.CALL_METHOD, expr.line, expr.col);
						this.emitU16(cIdx);
						this.emitU16(icSlot);
						this.emitU16(expr.args.length);
						return;
					}
					this.compileExpr(expr.callee.obj);
					this.compileExpr(expr.callee.prop);
					for (const a of expr.args) this.compileExpr(a);
					this.emit(OP.CALL_ELEM, expr.line, expr.col);
					this.emitU16(expr.args.length);
					return;
				}
				this.compileExpr(expr.callee);
				for (const a of expr.args) this.compileExpr(a);
				this.emit(expr.isNew ? OP.CONSTRUCT : OP.CALL, expr.line, expr.col);
				this.emitU16(expr.args.length);
				return;
			}
			case 'Array':
				for (const el of expr.elements) this.compileExpr(el);
				this.emit(OP.MAKE_ARRAY, expr.line, expr.col);
				this.emitU16(expr.elements.length);
				return;
			case 'Object':
				for (const p of expr.props) {
					const kIdx = this.addConst(p.key);
					this.emit(OP.PUSH_CONST);
					this.emitU16(kIdx);
					if (p.value.type === 'Function' && p.value.name === null) {
						this.compileFunctionExpr(
							p.key,
							p.value.params,
							p.value.body,
							p.value.line,
							p.value.col,
							false,
							Boolean(p.value.isArrow),
						);
					} else {
						this.compileExpr(p.value);
					}
				}
				this.emit(OP.MAKE_OBJECT, expr.line, expr.col);
				this.emitU16(expr.props.length);
				return;
			case 'Function':
				this.compileFunctionExpr(
					expr.name,
					expr.params,
					expr.body,
					expr.line,
					expr.col,
					expr.name !== null,
					Boolean(expr.isArrow),
				);
				return;
		}
	}
}

function stmtsHaveLexDecl(stmts: Stmt[]): boolean {
	for (const s of stmts) {
		switch (s.type) {
			case 'VarDecl':
				if (s.kind !== 'var') return true;
				break;
			case 'Block':
				if (stmtsHaveLexDecl(s.body)) return true;
				break;
			case 'If':
				if (stmtsHaveLexDecl([s.cons])) return true;
				if (s.alt && stmtsHaveLexDecl([s.alt])) return true;
				break;
			case 'While':
				if (stmtsHaveLexDecl([s.body])) return true;
				break;
			case 'For':
				if (
					s.init &&
					'kind' in s.init &&
					(s.init.kind === 'let' || s.init.kind === 'const')
				) {
					return true;
				}
				if (stmtsHaveLexDecl([s.body])) return true;
				break;
			case 'Try':
				if (stmtsHaveLexDecl(s.block)) return true;
				if (s.handlerBody && stmtsHaveLexDecl(s.handlerBody)) return true;
				if (s.finalizer && stmtsHaveLexDecl(s.finalizer)) return true;
				break;
			default:
				break;
		}
	}
	return false;
}

function exprRefsAnyName(e: Expr, names: Set<string>): boolean {
	switch (e.type) {
		case 'Ident':
			return names.has(e.name);
		case 'Function': {
			for (let i = 0; i < e.body.length; i++) {
				if (stmtRefsAnyName(e.body[i], names)) return true;
			}
			return false;
		}
		case 'Unary':
		case 'Update':
			return exprRefsAnyName(e.arg, names);
		case 'Binary':
		case 'Logical':
		case 'Assign':
			return exprRefsAnyName(e.left, names) || exprRefsAnyName(e.right, names);
		case 'Cond':
			return (
				exprRefsAnyName(e.test, names) ||
				exprRefsAnyName(e.cons, names) ||
				exprRefsAnyName(e.alt, names)
			);
		case 'Member':
			return exprRefsAnyName(e.obj, names) || exprRefsAnyName(e.prop, names);
		case 'Call': {
			if (exprRefsAnyName(e.callee, names)) return true;
			for (let i = 0; i < e.args.length; i++) {
				if (exprRefsAnyName(e.args[i], names)) return true;
			}
			return false;
		}
		case 'Array': {
			for (let i = 0; i < e.elements.length; i++) {
				if (exprRefsAnyName(e.elements[i], names)) return true;
			}
			return false;
		}
		case 'Object': {
			for (let i = 0; i < e.props.length; i++) {
				if (exprRefsAnyName(e.props[i].value, names)) return true;
			}
			return false;
		}
		default:
			return false;
	}
}

function stmtRefsAnyName(s: Stmt, names: Set<string>): boolean {
	switch (s.type) {
		case 'FuncDecl': {
			for (let i = 0; i < s.body.length; i++) {
				if (stmtRefsAnyName(s.body[i], names)) return true;
			}
			return false;
		}
		case 'ExprStmt':
			return exprRefsAnyName(s.expr, names);
		case 'VarDecl': {
			for (let i = 0; i < s.decls.length; i++) {
				const init = s.decls[i].init;
				if (init !== null && exprRefsAnyName(init, names)) return true;
			}
			return false;
		}
		case 'Block': {
			for (let i = 0; i < s.body.length; i++) {
				if (stmtRefsAnyName(s.body[i], names)) return true;
			}
			return false;
		}
		case 'If':
			return (
				exprRefsAnyName(s.test, names) ||
				stmtRefsAnyName(s.cons, names) ||
				(s.alt !== null && stmtRefsAnyName(s.alt, names))
			);
		case 'While':
			return exprRefsAnyName(s.test, names) || stmtRefsAnyName(s.body, names);
		case 'For':
			return (
				(s.init !== null &&
					('decls' in s.init ||
					s.init.type === 'Empty' ||
					s.init.type === 'Block'
						? stmtRefsAnyName(s.init as Stmt, names)
						: exprRefsAnyName(s.init as Expr, names))) ||
				(s.test !== null && exprRefsAnyName(s.test, names)) ||
				(s.update !== null && exprRefsAnyName(s.update, names)) ||
				stmtRefsAnyName(s.body, names)
			);
		case 'Return':
			return s.arg !== null && exprRefsAnyName(s.arg, names);
		case 'Throw':
			return exprRefsAnyName(s.arg, names);
		case 'Try': {
			for (let i = 0; i < s.block.length; i++) {
				if (stmtRefsAnyName(s.block[i], names)) return true;
			}
			if (s.handlerBody !== null) {
				for (let i = 0; i < s.handlerBody.length; i++) {
					if (stmtRefsAnyName(s.handlerBody[i], names)) return true;
				}
			}
			if (s.finalizer !== null) {
				for (let i = 0; i < s.finalizer.length; i++) {
					if (stmtRefsAnyName(s.finalizer[i], names)) return true;
				}
			}
			return false;
		}
		default:
			return false;
	}
}

function stmtsHaveTdzRef(stmts: Stmt[]): boolean {
	let lexNames: Set<string> | null = null;
	for (const s of stmts) {
		if (s.type === 'VarDecl' && s.kind !== 'var') {
			if (!lexNames) lexNames = new Set();
			for (const d of s.decls) lexNames.add(d.name);
		}
	}
	if (!lexNames) return false;
	const initialized = new Set<string>();
	for (const s of stmts) {
		if (s.type === 'VarDecl' && s.kind !== 'var') {
			const pending = new Set<string>();
			for (const name of lexNames) {
				if (!initialized.has(name)) pending.add(name);
			}
			for (const d of s.decls) {
				if (d.init !== null && exprRefsAnyName(d.init, pending)) return true;
				initialized.add(d.name);
				pending.delete(d.name);
			}
			continue;
		}
		const pending = new Set<string>();
		for (const name of lexNames) {
			if (!initialized.has(name)) pending.add(name);
		}
		if (pending.size > 0 && stmtRefsAnyName(s, pending)) return true;
	}
	return false;
}

function exprContainsThis(e: Expr): boolean {
	switch (e.type) {
		case 'Ident':
			return e.name === 'this';
		case 'Function':
			// Nested regular functions bind their own `this`.
			return false;
		case 'Unary':
		case 'Update':
			return exprContainsThis(e.arg);
		case 'Binary':
		case 'Logical':
		case 'Assign':
			return exprContainsThis(e.left) || exprContainsThis(e.right);
		case 'Cond':
			return (
				exprContainsThis(e.test) ||
				exprContainsThis(e.cons) ||
				exprContainsThis(e.alt)
			);
		case 'Member':
			return exprContainsThis(e.obj) || exprContainsThis(e.prop);
		case 'Call': {
			if (exprContainsThis(e.callee)) return true;
			for (let i = 0; i < e.args.length; i++) {
				if (exprContainsThis(e.args[i])) return true;
			}
			return false;
		}
		case 'Array': {
			for (let i = 0; i < e.elements.length; i++) {
				if (exprContainsThis(e.elements[i])) return true;
			}
			return false;
		}
		case 'Object': {
			for (let i = 0; i < e.props.length; i++) {
				if (exprContainsThis(e.props[i].value)) return true;
			}
			return false;
		}
		default:
			return false;
	}
}

function stmtContainsThis(s: Stmt): boolean {
	switch (s.type) {
		case 'FuncDecl':
			return false;
		case 'ExprStmt':
			return exprContainsThis(s.expr);
		case 'VarDecl': {
			for (let i = 0; i < s.decls.length; i++) {
				const init = s.decls[i].init;
				if (init !== null && exprContainsThis(init)) return true;
			}
			return false;
		}
		case 'Block': {
			for (let i = 0; i < s.body.length; i++) {
				if (stmtContainsThis(s.body[i])) return true;
			}
			return false;
		}
		case 'If':
			return (
				exprContainsThis(s.test) ||
				stmtContainsThis(s.cons) ||
				(s.alt !== null && stmtContainsThis(s.alt))
			);
		case 'While':
			return exprContainsThis(s.test) || stmtContainsThis(s.body);
		case 'For':
			return (
				(s.init !== null &&
					('decls' in s.init ||
					s.init.type === 'Empty' ||
					s.init.type === 'Block'
						? stmtContainsThis(s.init as Stmt)
						: exprContainsThis(s.init as Expr))) ||
				(s.test !== null && exprContainsThis(s.test)) ||
				(s.update !== null && exprContainsThis(s.update)) ||
				stmtContainsThis(s.body)
			);
		case 'Return':
			return s.arg !== null && exprContainsThis(s.arg);
		case 'Throw':
			return exprContainsThis(s.arg);
		case 'Try': {
			for (let i = 0; i < s.block.length; i++) {
				if (stmtContainsThis(s.block[i])) return true;
			}
			if (s.handlerBody !== null) {
				for (let i = 0; i < s.handlerBody.length; i++) {
					if (stmtContainsThis(s.handlerBody[i])) return true;
				}
			}
			if (s.finalizer !== null) {
				for (let i = 0; i < s.finalizer.length; i++) {
					if (stmtContainsThis(s.finalizer[i])) return true;
				}
			}
			return false;
		}
		default:
			return false;
	}
}

function exprContainsFunction(e: Expr): boolean {
	switch (e.type) {
		case 'Function':
			return true;
		case 'Unary':
		case 'Update':
			return exprContainsFunction(e.arg);
		case 'Binary':
		case 'Logical':
		case 'Assign':
			return exprContainsFunction(e.left) || exprContainsFunction(e.right);
		case 'Cond':
			return (
				exprContainsFunction(e.test) ||
				exprContainsFunction(e.cons) ||
				exprContainsFunction(e.alt)
			);
		case 'Member':
			return exprContainsFunction(e.obj) || exprContainsFunction(e.prop);
		case 'Call':
			return (
				exprContainsFunction(e.callee) || e.args.some(exprContainsFunction)
			);
		case 'Array':
			return e.elements.some(exprContainsFunction);
		case 'Object':
			return e.props.some((p) => exprContainsFunction(p.value));
		default:
			return false;
	}
}

function stmtContainsFunction(s: Stmt): boolean {
	switch (s.type) {
		case 'FuncDecl':
			return true;
		case 'ExprStmt':
			return exprContainsFunction(s.expr);
		case 'VarDecl':
			return s.decls.some(
				(d) => d.init !== null && exprContainsFunction(d.init),
			);
		case 'Block':
			return s.body.some(stmtContainsFunction);
		case 'If':
			return (
				exprContainsFunction(s.test) ||
				stmtContainsFunction(s.cons) ||
				(s.alt !== null && stmtContainsFunction(s.alt))
			);
		case 'While':
			return exprContainsFunction(s.test) || stmtContainsFunction(s.body);
		case 'For':
			return (
				(s.init !== null &&
					('decls' in s.init ||
					s.init.type === 'Empty' ||
					s.init.type === 'Block'
						? stmtContainsFunction(s.init as Stmt)
						: exprContainsFunction(s.init as Expr))) ||
				(s.test !== null && exprContainsFunction(s.test)) ||
				(s.update !== null && exprContainsFunction(s.update)) ||
				stmtContainsFunction(s.body)
			);
		case 'Return':
			return s.arg !== null && exprContainsFunction(s.arg);
		case 'Throw':
			return exprContainsFunction(s.arg);
		case 'Try':
			return (
				s.block.some(stmtContainsFunction) ||
				(s.handlerBody !== null && s.handlerBody.some(stmtContainsFunction)) ||
				(s.finalizer !== null && s.finalizer.some(stmtContainsFunction))
			);
		default:
			return false;
	}
}

function countAstOps(stmts: Stmt[]): number {
	let count = 0;
	const walkExpr = (e: Expr): void => {
		count++;
		switch (e.type) {
			case 'Unary':
				walkExpr(e.arg);
				break;
			case 'Binary':
			case 'Logical':
			case 'Assign':
				walkExpr(e.left);
				walkExpr(e.right);
				break;
			case 'Cond':
				walkExpr(e.test);
				walkExpr(e.cons);
				walkExpr(e.alt);
				break;
			case 'Update':
				walkExpr(e.arg);
				break;
			case 'Member':
				walkExpr(e.obj);
				walkExpr(e.prop);
				break;
			case 'Call':
				walkExpr(e.callee);
				for (const a of e.args) walkExpr(a);
				break;
			case 'Array':
				for (const el of e.elements) walkExpr(el);
				break;
			case 'Object':
				for (const p of e.props) walkExpr(p.value);
				break;
			case 'Function':
				count += countAstOps(e.body);
				break;
		}
	};
	for (const s of stmts) {
		count++;
		switch (s.type) {
			case 'ExprStmt':
				walkExpr(s.expr);
				break;
			case 'VarDecl':
				for (const d of s.decls) if (d.init) walkExpr(d.init);
				break;
			case 'Block':
				count += countAstOps(s.body);
				break;
			case 'If':
				walkExpr(s.test);
				count += countAstOps([s.cons]);
				if (s.alt) count += countAstOps([s.alt]);
				break;
			case 'While':
				walkExpr(s.test);
				count += countAstOps([s.body]);
				break;
			case 'For':
				if (s.init) {
					if ('decls' in s.init) count += countAstOps([s.init]);
					else walkExpr(s.init as Expr);
				}
				if (s.test) walkExpr(s.test);
				if (s.update) walkExpr(s.update);
				count += countAstOps([s.body]);
				break;
			case 'Return':
				if (s.arg) walkExpr(s.arg);
				break;
			case 'Throw':
				walkExpr(s.arg);
				break;
			case 'Try':
				count += countAstOps(s.block);
				if (s.handlerBody) count += countAstOps(s.handlerBody);
				if (s.finalizer) count += countAstOps(s.finalizer);
				break;
			case 'FuncDecl':
				count += countAstOps(s.body);
				break;
		}
	}
	return count;
}

/**
 * Compiles JS source into a canonical AOT-optimized `ESTG` v1 bytecode module.
 * Returns `null` if the source uses syntax outside the bytecode subset (so
 * callers can seamlessly fall back to native `vm.Script`/compartment execution).
 */
export function compileToBytecode(
	source: string,
	filename = 'stomp-vm.js',
	v8CachedData?: Uint8Array,
): CompiledBytecodeModule | null {
	let rawAst: Stmt[];
	try {
		const tokens = tokenize(source);
		rawAst = new Parser(tokens).parseProgram();
	} catch {
		return null;
	}

	const originalOps = countAstOps(rawAst);
	const aotCounters: AOTCounters = {
		foldedConstants: 0,
		deadBranchesEliminated: 0,
	};
	const optAst = optimizeStmtList(rawAst, aotCounters);
	const optimizedOps = countAstOps(optAst);

	const functions: FunctionBytecode[] = [];
	functions.push(null as unknown as FunctionBytecode);

	const top = new FnCompiler('<main>', [], null, functions, true);
	try {
		top.compileBody(optAst);
	} catch {
		return null;
	}

	const topLocals = new Set<string>();
	for (const s of optAst) {
		if (s.type === 'VarDecl' && s.kind !== 'var') {
			for (const d of s.decls) topLocals.add(d.name);
		}
	}
	const topScope: JitScope = { set: topLocals, parent: null };
	const last = optAst[optAst.length - 1];
	let jitSource: string;
	if (last && last.type === 'ExprStmt') {
		let prefix = '';
		for (let i = 0; i < optAst.length - 1; i++) {
			if (i > 0) prefix += ' ';
			prefix += emitJitStmt(optAst[i], topScope, true);
		}
		jitSource = `${prefix} return (${emitJitExpr(last.expr, topScope)});`;
	} else {
		jitSource = joinJitStmts(optAst, topScope, true);
	}

	functions[0] = {
		name: top.name,
		params: top.params,
		locals: top.locals,
		upvalues: top.upvalues,
		freeGlobals: top.freeGlobals,
		constants: top.constants,
		code: new Uint8Array(top.bytes),
		icSiteCount: top.icSiteCount,
		sourceMap: top.sourceMap,
		jitSource,
	};

	const sourceBytes = textEncoder.encode(source);
	return {
		filename,
		sourceHash: sha256Bytes(sourceBytes),
		sourceByteLen: sourceBytes.length,
		functions,
		aot: {
			originalOps,
			optimizedOps,
			foldedConstants: aotCounters.foldedConstants,
			deadBranchesEliminated: aotCounters.deadBranchesEliminated,
			peepholeEliminated: Math.max(0, originalOps - optimizedOps),
		},
		v8CachedData,
	};
}

// ---- ESTG v1 Binary Serialization & Strict Validation ------------------------

const F64_SCRATCH_BUF = new ArrayBuffer(8);
const F64_SCRATCH_VIEW = new DataView(F64_SCRATCH_BUF);
const F64_SCRATCH_U8 = new Uint8Array(F64_SCRATCH_BUF);

class BinWriter {
	buf: Uint8Array;
	pos: number;

	constructor(initialCap = 512, startOffset = 0) {
		this.buf = new Uint8Array(initialCap);
		this.pos = startOffset;
	}

	ensure(extra: number): void {
		const need = this.pos + extra;
		if (need <= this.buf.length) return;
		let cap = this.buf.length << 1;
		while (cap < need) cap <<= 1;
		const next = new Uint8Array(cap);
		next.set(this.buf.subarray(0, this.pos), 0);
		this.buf = next;
	}

	u8(v: number): void {
		this.ensure(1);
		this.buf[this.pos++] = v & 0xff;
	}

	u32(v: number): void {
		this.ensure(4);
		const u = v >>> 0;
		const p = this.pos;
		const b = this.buf;
		b[p] = u & 0xff;
		b[p + 1] = (u >>> 8) & 0xff;
		b[p + 2] = (u >>> 16) & 0xff;
		b[p + 3] = (u >>> 24) & 0xff;
		this.pos = p + 4;
	}

	f64(v: number): void {
		this.ensure(8);
		F64_SCRATCH_VIEW.setFloat64(0, v, true);
		this.buf.set(F64_SCRATCH_U8, this.pos);
		this.pos += 8;
	}

	bytes(arr: Uint8Array): void {
		this.u32(arr.length);
		this.ensure(arr.length);
		this.buf.set(arr, this.pos);
		this.pos += arr.length;
	}

	str(s: string): void {
		const len = s.length;
		if (len <= 16) {
			this.ensure(4 + len);
			const b = this.buf;
			const start = this.pos + 4;
			for (let i = 0; i < len; i++) {
				const c = s.charCodeAt(i);
				if (c >= 0x80) {
					this.bytes(textEncoder.encode(s));
					return;
				}
				b[start + i] = c;
			}
			const p = this.pos;
			b[p] = len & 0xff;
			b[p + 1] = (len >>> 8) & 0xff;
			b[p + 2] = (len >>> 16) & 0xff;
			b[p + 3] = (len >>> 24) & 0xff;
			this.pos = start + len;
			return;
		}
		this.ensure(4 + len);
		let b = this.buf;
		const p = this.pos;
		const start = p + 4;
		let res = textEncoder.encodeInto(s, b.subarray(start));
		let written = res.written ?? 0;
		const read = res.read ?? 0;
		if (read < len) {
			this.ensure(4 + written + (len - read) * 3);
			b = this.buf;
			res = textEncoder.encodeInto(s, b.subarray(start));
			written = res.written ?? 0;
		}
		b[p] = written & 0xff;
		b[p + 1] = (written >>> 8) & 0xff;
		b[p + 2] = (written >>> 16) & 0xff;
		b[p + 3] = (written >>> 24) & 0xff;
		this.pos = start + written;
	}
}

const ASCII_CHAR_LUT = new Array<string>(128);
for (let i = 0; i < 128; i++) ASCII_CHAR_LUT[i] = String.fromCharCode(i);

class BinReader {
	pos = 0;
	private view: DataView | null = null;
	readonly len: number;
	constructor(readonly buf: Uint8Array) {
		this.len = buf.length;
	}

	u8(): number {
		if (this.pos + 1 > this.len) throw new RangeError('ESTG truncated');
		return this.buf[this.pos++];
	}

	u32(): number {
		const p = this.pos;
		if (p + 4 > this.len) throw new RangeError('ESTG truncated');
		const b = this.buf;
		this.pos = p + 4;
		return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
	}

	f64(): number {
		const p = this.pos;
		if (p + 8 > this.len) throw new RangeError('ESTG truncated');
		if (!this.view) {
			this.view = new DataView(
				this.buf.buffer,
				this.buf.byteOffset,
				this.buf.byteLength,
			);
		}
		const v = this.view.getFloat64(p, true);
		this.pos = p + 8;
		return v;
	}

	bytes(): Uint8Array {
		const len = this.u32();
		const p = this.pos;
		if (p + len > this.len) throw new RangeError('ESTG truncated');
		const out = this.buf.slice(p, p + len);
		this.pos = p + len;
		return out;
	}

	skipBytes(): void {
		const len = this.u32();
		if (this.pos + len > this.len) throw new RangeError('ESTG truncated');
		this.pos += len;
	}

	str(): string {
		const len = this.u32();
		const p = this.pos;
		if (p + len > this.len) throw new RangeError('ESTG truncated');
		this.pos = p + len;
		if (len === 0) return '';
		const b = this.buf;
		if (len === 1 && b[p] < 0x80) return ASCII_CHAR_LUT[b[p]];
		if (len === 2 && (b[p] | b[p + 1]) < 0x80) {
			return ASCII_CHAR_LUT[b[p]] + ASCII_CHAR_LUT[b[p + 1]];
		}
		// Fast ASCII path for short identifiers/keys (avoids slice + TextDecoder).
		if (len <= 24) {
			let out = '';
			const end = p + len;
			const main = p + (len & ~3);
			let i = p;
			for (; i < main; i += 4) {
				const b0 = b[i];
				const b1 = b[i + 1];
				const b2 = b[i + 2];
				const b3 = b[i + 3];
				if ((b0 | b1 | b2 | b3) >= 0x80) {
					return textDecoder.decode(b.subarray(p, end));
				}
				out += String.fromCharCode(b0, b1, b2, b3);
			}
			for (; i < end; i++) {
				const c = b[i];
				if (c >= 0x80) {
					return textDecoder.decode(b.subarray(p, end));
				}
				out += ASCII_CHAR_LUT[c];
			}
			return out;
		}
		return textDecoder.decode(b.subarray(p, p + len));
	}
}

export function serializeEstg(mod: CompiledBytecodeModule): Uint8Array {
	const estCap =
		128 +
		mod.functions.length * 512 +
		(mod.v8CachedData ? mod.v8CachedData.length : 0);
	const w = new BinWriter(estCap, ESTG_HEADER_BYTES);
	w.str(mod.filename);
	w.u32(mod.aot.originalOps);
	w.u32(mod.aot.optimizedOps);
	w.u32(mod.aot.foldedConstants);
	w.u32(mod.aot.deadBranchesEliminated);
	w.u32(mod.aot.peepholeEliminated);

	w.u32(mod.functions.length);
	for (let fi = 0; fi < mod.functions.length; fi++) {
		const fn = mod.functions[fi];
		w.str(fn.name);
		w.u32(fn.params.length);
		for (let i = 0; i < fn.params.length; i++) w.str(fn.params[i]);
		w.u32(fn.locals.length);
		for (let i = 0; i < fn.locals.length; i++) w.str(fn.locals[i]);
		w.u32(fn.upvalues.length);
		for (let i = 0; i < fn.upvalues.length; i++) {
			const u = fn.upvalues[i];
			w.u8(u.isLocal ? 1 : 0);
			w.u32(u.index);
		}
		w.u32(fn.freeGlobals.length);
		for (let i = 0; i < fn.freeGlobals.length; i++) w.str(fn.freeGlobals[i]);
		w.u32(fn.constants.length);
		for (let i = 0; i < fn.constants.length; i++) {
			const c = fn.constants[i];
			if (c === undefined) w.u8(0);
			else if (c === null) w.u8(1);
			else if (typeof c === 'boolean') {
				w.u8(2);
				w.u8(c ? 1 : 0);
			} else if (typeof c === 'number') {
				w.u8(3);
				w.f64(c);
			} else if (typeof c === 'string') {
				w.u8(4);
				w.str(c);
			} else {
				w.u8(5);
				w.u32(c.funcIndex);
			}
		}
		w.bytes(fn.code);
		w.u32(fn.icSiteCount);
		const sm = fn.sourceMap;
		const smLen = sm.length;
		w.u32(smLen);
		if (smLen > 0) {
			w.ensure(smLen * 12);
			const b = w.buf;
			let p = w.pos;
			for (let i = 0; i < smLen; i++) {
				const e = sm[i];
				let u = e[0] >>> 0;
				b[p] = u & 0xff;
				b[p + 1] = (u >>> 8) & 0xff;
				b[p + 2] = (u >>> 16) & 0xff;
				b[p + 3] = (u >>> 24) & 0xff;
				u = e[1] >>> 0;
				b[p + 4] = u & 0xff;
				b[p + 5] = (u >>> 8) & 0xff;
				b[p + 6] = (u >>> 16) & 0xff;
				b[p + 7] = (u >>> 24) & 0xff;
				u = e[2] >>> 0;
				b[p + 8] = u & 0xff;
				b[p + 9] = (u >>> 8) & 0xff;
				b[p + 10] = (u >>> 16) & 0xff;
				b[p + 11] = (u >>> 24) & 0xff;
				p += 12;
			}
			w.pos = p;
		}
		w.str(fn.jitSource);
	}

	const hasV8 = Boolean(mod.v8CachedData && mod.v8CachedData.length > 0);
	if (hasV8) {
		w.bytes(mod.v8CachedData!);
	}

	// Compute FNV32 directly over the payload slice and append trailer in place
	// to avoid allocating and copying separate rawPayload and payload buffers.
	const csum = fnv32(w.buf, ESTG_HEADER_BYTES, w.pos);
	w.u32(csum);
	const payloadLen = w.pos - ESTG_HEADER_BYTES;
	const b = w.buf;
	b.set(ESTG_MAGIC, 0);
	b[4] = ESTG_VERSION & 0xff;
	b[5] = (ESTG_VERSION >>> 8) & 0xff;
	b[6] = (ESTG_VERSION >>> 16) & 0xff;
	b[7] = (ESTG_VERSION >>> 24) & 0xff;
	const flags =
		IR_FLAG_HAS_AOT_HEADER |
		ESTG_FLAG_HAS_BYTECODE |
		(hasV8 ? ESTG_FLAG_HAS_V8_CACHE : 0);
	b[8] = flags & 0xff;
	b[9] = (flags >>> 8) & 0xff;
	b[10] = (flags >>> 16) & 0xff;
	b[11] = (flags >>> 24) & 0xff;
	b[12] = payloadLen & 0xff;
	b[13] = (payloadLen >>> 8) & 0xff;
	b[14] = (payloadLen >>> 16) & 0xff;
	b[15] = (payloadLen >>> 24) & 0xff;
	const srcByteLen = mod.sourceByteLen ?? 0;
	b[16] = srcByteLen & 0xff;
	b[17] = (srcByteLen >>> 8) & 0xff;
	b[18] = (srcByteLen >>> 16) & 0xff;
	b[19] = (srcByteLen >>> 24) & 0xff;
	const srcByteHi = Math.floor(srcByteLen / 0x100000000) >>> 0;
	b[20] = srcByteHi & 0xff;
	b[21] = (srcByteHi >>> 8) & 0xff;
	b[22] = (srcByteHi >>> 16) & 0xff;
	b[23] = (srcByteHi >>> 24) & 0xff;
	b.set(mod.sourceHash, 24);
	return b.subarray(0, w.pos);
}

export function deserializeEstg(
	raw: Uint8Array | ArrayBuffer,
	expectedSource: string,
): CompiledBytecodeModule | null {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	const totalLen = bytes.length;
	if (totalLen < ESTG_HEADER_BYTES) return null;
	if (
		bytes[0] !== ESTG_MAGIC[0] ||
		bytes[1] !== ESTG_MAGIC[1] ||
		bytes[2] !== ESTG_MAGIC[2] ||
		bytes[3] !== ESTG_MAGIC[3]
	) {
		return null;
	}
	const version =
		(bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
	if (version !== ESTG_VERSION) return null;
	const flags =
		(bytes[8] | (bytes[9] << 8) | (bytes[10] << 16) | (bytes[11] << 24)) >>> 0;
	if ((flags & ~ESTG_KNOWN_FLAGS) !== 0) return null;
	const payloadLen =
		(bytes[12] | (bytes[13] << 8) | (bytes[14] << 16) | (bytes[15] << 24)) >>>
		0;
	if (payloadLen !== totalLen - ESTG_HEADER_BYTES) return null;

	const storedLenLo =
		(bytes[16] | (bytes[17] << 8) | (bytes[18] << 16) | (bytes[19] << 24)) >>>
		0;
	const storedLenHi =
		(bytes[20] | (bytes[21] << 8) | (bytes[22] << 16) | (bytes[23] << 24)) >>>
		0;
	const storedSourceLen = storedLenHi * 0x100000000 + storedLenLo;
	const expectedLen = expectedSource.length;
	if (storedSourceLen < expectedLen || storedSourceLen > expectedLen * 3) {
		return null;
	}
	const expectedBytes = textEncoder.encode(expectedSource);
	if (storedSourceLen !== expectedBytes.length) return null;

	const expectedHash = sha256Bytes(expectedBytes);
	let hashDiff = 0;
	for (let i = 0; i < 32; i++) hashDiff |= expectedHash[i] ^ bytes[24 + i];
	if (hashDiff !== 0) return null;

	// If produced by external estrogen-wasm compile_to_ir (without our bytecode
	// flag), O(1) header validation succeeded; compile bytecode lazily on top.
	if ((flags & ESTG_FLAG_HAS_BYTECODE) === 0) {
		return compileToBytecode(expectedSource);
	}

	if (payloadLen < 4) return null;
	const rawPayload = bytes.subarray(
		ESTG_HEADER_BYTES,
		ESTG_HEADER_BYTES + payloadLen - 4,
	);
	const cOff = ESTG_HEADER_BYTES + payloadLen - 4;
	const storedChecksum =
		(bytes[cOff] |
			(bytes[cOff + 1] << 8) |
			(bytes[cOff + 2] << 16) |
			(bytes[cOff + 3] << 24)) >>>
		0;
	if (fnv32(rawPayload) !== storedChecksum) return null;

	try {
		const r = new BinReader(rawPayload);
		const filename = r.str();
		const originalOps = r.u32();
		const optimizedOps = r.u32();
		const foldedConstants = r.u32();
		const deadBranchesEliminated = r.u32();
		const peepholeEliminated = r.u32();
		const fnCount = r.u32();
		if (fnCount < 1 || fnCount > 65536) return null;
		const functions = new Array<FunctionBytecode>(fnCount);
		for (let f = 0; f < fnCount; f++) {
			const name = r.str();
			const paramCount = r.u32();
			if (paramCount > 4096) return null;
			const params = new Array<string>(paramCount);
			for (let i = 0; i < paramCount; i++) params[i] = r.str();
			const localCount = r.u32();
			if (localCount > 65536 || localCount < paramCount) return null;
			const locals = new Array<string>(localCount);
			for (let i = 0; i < localCount; i++) locals[i] = r.str();
			const upCount = r.u32();
			if (upCount > 65536) return null;
			const upvalues = new Array<UpvalueDescriptor>(upCount);
			for (let i = 0; i < upCount; i++) {
				upvalues[i] = { isLocal: r.u8() === 1, index: r.u32() };
			}
			const gCount = r.u32();
			if (gCount > 65536) return null;
			const freeGlobals = new Array<string>(gCount);
			for (let i = 0; i < gCount; i++) freeGlobals[i] = r.str();
			const cCount = r.u32();
			if (cCount > 65536) return null;
			const constants = new Array<ConstantValue>(cCount);
			for (let i = 0; i < cCount; i++) {
				const tag = r.u8();
				if (tag === 0) constants[i] = undefined;
				else if (tag === 1) constants[i] = null;
				else if (tag === 2) constants[i] = r.u8() === 1;
				else if (tag === 3) constants[i] = r.f64();
				else if (tag === 4) constants[i] = r.str();
				else if (tag === 5) {
					const fi = r.u32();
					if (fi >= fnCount) return null;
					constants[i] = { funcIndex: fi };
				} else return null;
			}
			const code = r.bytes();
			if (code.length > 4 * 1024 * 1024) return null;
			const icSiteCount = r.u32();
			if (icSiteCount > code.length || icSiteCount > 65536) return null;
			const smCount = r.u32();
			if (smCount > 262144) return null;
			const smBytes = smCount * 12;
			if (r.pos + smBytes > r.len) return null;
			const sourceMap = new Array<[number, number, number]>(smCount);
			const sb = r.buf;
			let sp = r.pos;
			for (let i = 0; i < smCount; i++) {
				const pc =
					(sb[sp] |
						(sb[sp + 1] << 8) |
						(sb[sp + 2] << 16) |
						(sb[sp + 3] << 24)) >>>
					0;
				const line =
					(sb[sp + 4] |
						(sb[sp + 5] << 8) |
						(sb[sp + 6] << 16) |
						(sb[sp + 7] << 24)) >>>
					0;
				const col =
					(sb[sp + 8] |
						(sb[sp + 9] << 8) |
						(sb[sp + 10] << 16) |
						(sb[sp + 11] << 24)) >>>
					0;
				sourceMap[i] = [pc, line, col];
				sp += 12;
			}
			r.pos = sp;
			// Never execute untrusted jitSource from deserialized cachedData.
			// Skip its bytes without decoding; Tier 2 regenerates from expectedSource.
			r.skipBytes();
			if (
				!validateBytecodeStream(
					code,
					locals.length,
					upvalues.length,
					freeGlobals.length,
					constants.length,
					icSiteCount,
				)
			) {
				return null;
			}
			functions[f] = {
				name,
				params,
				locals,
				upvalues,
				freeGlobals,
				constants,
				code,
				icSiteCount,
				sourceMap,
				jitSource: '',
			};
		}
		let v8CachedData: Uint8Array | undefined;
		if ((flags & ESTG_FLAG_HAS_V8_CACHE) !== 0) {
			v8CachedData = r.bytes();
		}
		return {
			filename,
			sourceHash: expectedHash,
			sourceByteLen: expectedBytes.length,
			functions,
			aot: {
				originalOps,
				optimizedOps,
				foldedConstants,
				deadBranchesEliminated,
				peepholeEliminated,
			},
			v8CachedData,
			trustedSource: expectedSource,
		};
	} catch {
		return null;
	}
}

function validateBytecodeStream(
	code: Uint8Array,
	localCount: number,
	upvalueCount: number,
	globalCount: number,
	constCount: number,
	icSiteCount: number,
): boolean {
	let pc = 0;
	const len = code.length;
	while (pc < len) {
		const op = code[pc++];
		switch (op) {
			case OP.PUSH_CONST: {
				if (pc + 2 > len) return false;
				const idx = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				if (idx >= constCount) return false;
				break;
			}
			case OP.LOAD_LOCAL:
			case OP.STORE_LOCAL: {
				if (pc + 2 > len) return false;
				const idx = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				if (idx >= localCount) return false;
				break;
			}
			case OP.LOAD_UPVALUE:
			case OP.STORE_UPVALUE: {
				if (pc + 2 > len) return false;
				const idx = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				if (idx >= upvalueCount) return false;
				break;
			}
			case OP.LOAD_GLOBAL:
			case OP.STORE_GLOBAL: {
				if (pc + 2 > len) return false;
				const idx = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				if (idx >= globalCount) return false;
				break;
			}
			case OP.GET_PROP_IC: {
				if (pc + 4 > len) return false;
				const c = code[pc] | (code[pc + 1] << 8);
				const ic = code[pc + 2] | (code[pc + 3] << 8);
				pc += 4;
				if (c >= constCount || ic >= icSiteCount) return false;
				break;
			}
			case OP.SET_PROP:
			case OP.MAKE_CLOSURE: {
				if (pc + 2 > len) return false;
				const c = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				if (c >= constCount) return false;
				break;
			}
			case OP.MAKE_ARRAY:
			case OP.MAKE_OBJECT:
			case OP.CALL:
			case OP.CALL_ELEM:
			case OP.CONSTRUCT: {
				if (pc + 2 > len) return false;
				pc += 2;
				break;
			}
			case OP.CALL_METHOD: {
				if (pc + 6 > len) return false;
				const c = code[pc] | (code[pc + 1] << 8);
				const ic = code[pc + 2] | (code[pc + 3] << 8);
				pc += 6;
				if (c >= constCount || ic >= icSiteCount) return false;
				break;
			}
			case OP.JUMP:
			case OP.JUMP_IF_FALSE:
			case OP.JUMP_IF_TRUE:
			case OP.JUMP_IF_NOT_NULLISH:
			case OP.LOOP_BACKEDGE:
			case OP.TRY_ENTER:
			case OP.FINALLY_ENTER: {
				if (pc + 4 > len) return false;
				const target =
					code[pc] |
					(code[pc + 1] << 8) |
					(code[pc + 2] << 16) |
					(code[pc + 3] << 24);
				pc += 4;
				if (target < 0 || target > len) return false;
				break;
			}
			case OP.PUSH_UNDEF:
			case OP.PUSH_NULL:
			case OP.PUSH_TRUE:
			case OP.PUSH_FALSE:
			case OP.POP:
			case OP.DUP:
			case OP.LOAD_THIS:
			case OP.GET_ELEM:
			case OP.SET_ELEM:
			case OP.ADD:
			case OP.SUB:
			case OP.MUL:
			case OP.DIV:
			case OP.MOD:
			case OP.POW:
			case OP.BIT_AND:
			case OP.BIT_OR:
			case OP.BIT_XOR:
			case OP.SHL:
			case OP.SHR:
			case OP.USHR:
			case OP.EQ:
			case OP.NEQ:
			case OP.STRICT_EQ:
			case OP.STRICT_NEQ:
			case OP.LT:
			case OP.LTE:
			case OP.GT:
			case OP.GTE:
			case OP.IN:
			case OP.INSTANCEOF:
			case OP.NEG:
			case OP.POS:
			case OP.NOT:
			case OP.BIT_NOT:
			case OP.TYPEOF:
			case OP.RETURN:
			case OP.THROW:
			case OP.TRY_EXIT:
			case OP.FINALLY_EXIT:
			case OP.FINALLY_END:
			case OP.HALT:
				break;
			default:
				return false;
		}
	}
	return true;
}

// ---- Tier 1 Bytecode VM (with Per-Site Inline Caches) + Tier 2 JIT -----------

interface ICSite {
	proto: object | null;
	prop: string;
	own: boolean;
}

interface UpvalueCell {
	value: unknown;
}

type JitInvoker = (
	env: Record<string, unknown>,
	thisArg: unknown,
	args: unknown[],
) => unknown;

interface CompiledFnRuntime {
	readonly fn: FunctionBytecode;
	readonly icSites: Array<ICSite | null>;
	readonly needsUpvalueCells: boolean;
	hotness: number;
	jitCache: WeakMap<object, JitInvoker>;
	jitSource: string;
	jitFailed: boolean;
}

const EMPTY_ARGS: unknown[] = [];
const EMPTY_UPVALUES: UpvalueCell[] = [];

function fnNeedsUpvalueCells(
	fn: FunctionBytecode,
	allFunctions: FunctionBytecode[],
): boolean {
	const code = fn.code;
	const len = code.length;
	let pc = 0;
	while (pc < len) {
		const op = code[pc++];
		switch (op) {
			case OP.MAKE_CLOSURE: {
				if (pc + 2 > len) return false;
				const cIdx = code[pc] | (code[pc + 1] << 8);
				pc += 2;
				const c = fn.constants[cIdx] as { funcIndex?: number } | undefined;
				if (c && typeof c.funcIndex === 'number') {
					const child = allFunctions[c.funcIndex];
					if (child) {
						for (let i = 0; i < child.upvalues.length; i++) {
							if (child.upvalues[i].isLocal) return true;
						}
					}
				}
				break;
			}
			case OP.PUSH_CONST:
			case OP.LOAD_LOCAL:
			case OP.STORE_LOCAL:
			case OP.LOAD_UPVALUE:
			case OP.STORE_UPVALUE:
			case OP.LOAD_GLOBAL:
			case OP.STORE_GLOBAL:
			case OP.SET_PROP:
			case OP.MAKE_ARRAY:
			case OP.MAKE_OBJECT:
			case OP.CALL:
			case OP.CALL_ELEM:
			case OP.CONSTRUCT:
				pc += 2;
				break;
			case OP.GET_PROP_IC:
			case OP.JUMP:
			case OP.JUMP_IF_FALSE:
			case OP.JUMP_IF_TRUE:
			case OP.JUMP_IF_NOT_NULLISH:
			case OP.LOOP_BACKEDGE:
			case OP.TRY_ENTER:
			case OP.FINALLY_ENTER:
				pc += 4;
				break;
			case OP.CALL_METHOD:
				pc += 6;
				break;
			default:
				break;
		}
	}
	return false;
}

interface ExecBudget {
	steps: number;
	maxSteps: number;
	deadlineMs: number;
}

type PendingCompletion =
	| { kind: 'normal' }
	| { kind: 'return'; value: unknown }
	| { kind: 'throw'; value: unknown };

interface FinallyFrame {
	readonly pc: number;
	readonly tryDepth: number;
}

const REALM_TRAMPOLINE_CACHE = new WeakMap<
	object,
	(invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function
>();

function getRealmClosureWrapper(
	env: Record<string, unknown>,
):
	| ((invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function)
	| null {
	const cached = REALM_TRAMPOLINE_CACHE.get(env);
	if (cached) return cached;
	const EnvFn = env.Function;
	if (typeof EnvFn !== 'function') return null;
	try {
		const wrapper = (EnvFn as FunctionConstructor)(
			'__inv__',
			'return function() { var a = new Array(arguments.length); for (var i = 0; i < arguments.length; i++) a[i] = arguments[i]; return __inv__(this, a); };',
		) as (invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function;
		REALM_TRAMPOLINE_CACHE.set(env, wrapper);
		return wrapper;
	} catch {
		return null;
	}
}

const REALM_ARROW_TRAMPOLINE_CACHE = new WeakMap<
	object,
	(invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function
>();

function getRealmArrowWrapper(
	env: Record<string, unknown>,
):
	| ((invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function)
	| null {
	const cached = REALM_ARROW_TRAMPOLINE_CACHE.get(env);
	if (cached) return cached;
	const EnvFn = env.Function;
	if (typeof EnvFn !== 'function') return null;
	try {
		// Real arrow trampoline so `new arrow()` and `new arrow.bind(...)()`
		// throw TypeError per ECMA-262 15.3.
		const wrapper = (EnvFn as FunctionConstructor)(
			'__inv__',
			'return (...a) => __inv__(undefined, a);',
		) as (invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function;
		REALM_ARROW_TRAMPOLINE_CACHE.set(env, wrapper);
		return wrapper;
	} catch {
		return null;
	}
}

export interface BytecodeEngineOptions {
	hotThreshold?: number;
	executionMode?: ExecutionMode;
	maxInstructions?: number;
}

export interface BytecodeExecuteOptions {
	timeoutMs?: number;
	maxInstructions?: number;
	compileJit?: (source: string) => (env: Record<string, unknown>) => unknown;
}

export class BytecodeEngine {
	readonly module: CompiledBytecodeModule;
	readonly hotThreshold: number;
	readonly executionMode: ExecutionMode;
	readonly maxInstructions: number;
	readonly #runtimes: CompiledFnRuntime[];

	#tier: ExecutionTier = 'bytecode';
	#jitPromotions = 0;
	#icHits = 0;
	#icMisses = 0;
	#cachedDataHits = 0;
	#cachedDataRejected = 0;
	#derivedJitSources: string[] | null = null;

	constructor(
		module: CompiledBytecodeModule,
		options: BytecodeEngineOptions | null = {},
		fromCache = false,
	) {
		if (
			!module ||
			!Array.isArray(module.functions) ||
			module.functions.length === 0
		) {
			throw new TypeError('Invalid compiled bytecode module: no functions');
		}
		const opts = options ?? {};
		this.module = module;
		const rawHot = opts.hotThreshold ?? 20;
		this.hotThreshold = Number.isFinite(rawHot) ? Math.max(1, rawHot) : 20;
		this.executionMode = opts.executionMode ?? 'tiered';
		this.maxInstructions = opts.maxInstructions ?? 50_000_000;
		if (fromCache) this.#cachedDataHits = 1;
		this.#runtimes = module.functions.map((fn) => {
			const safeIc = Math.min(fn.icSiteCount, fn.code.length, 65536);
			return {
				fn,
				icSites: new Array<ICSite | null>(safeIc).fill(null),
				needsUpvalueCells: fnNeedsUpvalueCells(fn, module.functions),
				hotness: 0,
				jitCache: new WeakMap(),
				jitSource: fn.jitSource,
				jitFailed: false,
			};
		});
	}

	markCachedDataRejected(): void {
		this.#cachedDataRejected++;
	}

	stats(): BytecodeRuntimeStats {
		let bytecodeSize = 0;
		for (const f of this.module.functions) bytecodeSize += f.code.length;
		return {
			tier: this.#tier,
			aotOptimizedOps:
				this.module.aot.foldedConstants +
				this.module.aot.deadBranchesEliminated +
				this.module.aot.peepholeEliminated,
			jitPromotions: this.#jitPromotions,
			icHits: this.#icHits,
			icMisses: this.#icMisses,
			cachedDataHits: this.#cachedDataHits,
			cachedDataRejected: this.#cachedDataRejected,
			bytecodeSize,
			originalOps: this.module.aot.originalOps,
			optimizedOps: this.module.aot.optimizedOps,
		};
	}

	execute(
		env: Record<string, unknown>,
		options?: BytecodeExecuteOptions,
	): unknown {
		const hasTimeout =
			options !== undefined &&
			options.timeoutMs !== undefined &&
			options.timeoutMs > 0;
		// Zero-allocation fast path when top-level is already promoted to Tier 2 JIT.
		if (!hasTimeout) {
			const cachedJit = this.#runtimes[0].jitCache.get(env);
			if (cachedJit !== undefined) {
				return cachedJit(env, env, EMPTY_ARGS);
			}
		}
		const budget: ExecBudget = {
			steps: 0,
			maxSteps: options?.maxInstructions ?? this.maxInstructions,
			deadlineMs: hasTimeout ? Date.now() + options.timeoutMs! : 0,
		};
		return this.#invokeRuntime(
			0,
			env,
			EMPTY_ARGS,
			EMPTY_UPVALUES,
			env,
			budget,
			options?.compileJit,
		);
	}

	#resolveTrustedJitSource(fnIndex: number, rt: CompiledFnRuntime): string {
		if (rt.jitSource) return rt.jitSource;
		// For deserialized ESTG cachedData, never trust binary jitSource:
		// lazily regenerate from the SHA-256-verified expectedSource.
		if (!this.#derivedJitSources && this.module.trustedSource) {
			const fresh = compileToBytecode(
				this.module.trustedSource,
				this.module.filename,
			);
			this.#derivedJitSources = fresh
				? fresh.functions.map((f) => f.jitSource)
				: [];
		}
		const derived = this.#derivedJitSources?.[fnIndex] ?? '';
		rt.jitSource = derived;
		return derived;
	}

	#tryPromoteJit(
		fnIndex: number,
		rt: CompiledFnRuntime,
		isClosure: boolean,
		env: Record<string, unknown>,
		compileJit?: (source: string) => (env: Record<string, unknown>) => unknown,
	): JitInvoker | null {
		if (this.executionMode === 'bytecode' || rt.jitFailed) {
			return null;
		}
		const existing = rt.jitCache.get(env);
		if (existing) return existing;
		const src = this.#resolveTrustedJitSource(fnIndex, rt);
		if (!src) {
			rt.jitFailed = true;
			return null;
		}
		try {
			let compiled: (env: Record<string, unknown>) => unknown;
			if (compileJit) {
				compiled = compileJit(src);
			} else if (typeof env.Function === 'function') {
				compiled = (env.Function as FunctionConstructor)(
					'__vdom_env__',
					src,
				) as (env: Record<string, unknown>) => unknown;
			} else {
				compiled = new Function('__vdom_env__', src) as (
					env: Record<string, unknown>,
				) => unknown;
			}
			let invoker: JitInvoker;
			if (isClosure) {
				// Bind the closure factory once for this env (jitCache is per-env).
				const boundFn = compiled(env) as (...a: unknown[]) => unknown;
				invoker = (_callEnv, thisArg, callArgs) =>
					Reflect.apply(boundFn, thisArg, callArgs);
			} else {
				invoker = (callEnv, thisArg) => compiled.call(thisArg, callEnv);
			}
			rt.jitCache.set(env, invoker);
			this.#jitPromotions++;
			this.#tier = 'jit';
			return invoker;
		} catch {
			// Strict CSP (no unsafe-eval): stay on Tier 1 bytecode cleanly.
			rt.jitFailed = true;
			return null;
		}
	}

	#makeTypeError(env: Record<string, unknown>, msg: string): Error {
		const RealmTE = env.TypeError;
		if (typeof RealmTE === 'function') {
			return new (RealmTE as TypeErrorConstructor)(msg);
		}
		return new TypeError(msg);
	}

	#getPropWithICSlow(
		icSites: Array<ICSite | null>,
		icSlot: number,
		obj: unknown,
		prop: string,
		env: Record<string, unknown>,
	): unknown {
		if (obj === null || obj === undefined) {
			throw this.#makeTypeError(
				env,
				`Cannot read properties of ${String(obj)} (reading '${prop}')`,
			);
		}
		const target = obj as Record<string, unknown>;
		const proto = typeof obj === 'object' ? Object.getPrototypeOf(obj) : null;
		this.#icMisses++;
		icSites[icSlot] = {
			proto,
			prop,
			own: Object.prototype.hasOwnProperty.call(target, prop),
		};
		return target[prop];
	}

	#checkBudgetSlow(budget: ExecBudget, env: Record<string, unknown>): void {
		if (budget.steps > budget.maxSteps) {
			const RealmErr = env.RangeError;
			if (typeof RealmErr === 'function') {
				throw new (RealmErr as RangeErrorConstructor)(
					'Script execution exceeded instruction budget',
				);
			}
			throw new RangeError('Script execution exceeded instruction budget');
		}
		if (budget.deadlineMs > 0 && Date.now() > budget.deadlineMs) {
			const RealmErr = env.Error;
			if (typeof RealmErr === 'function') {
				throw new (RealmErr as ErrorConstructor)('Script execution timed out.');
			}
			throw new Error('Script execution timed out.');
		}
	}

	#invokeRuntime(
		fnIndex: number,
		env: Record<string, unknown>,
		args: unknown[],
		upvalues: UpvalueCell[],
		thisArg: unknown,
		budget: ExecBudget,
		compileJit?: (source: string) => (env: Record<string, unknown>) => unknown,
	): unknown {
		const rt = this.#runtimes[fnIndex];
		if (!rt) {
			throw this.#makeTypeError(env, `Invalid function index ${fnIndex}`);
		}
		const fn = rt.fn;

		// Fast path: already promoted to Tier 2 JIT for this env (when no timeout budget requires step checks).
		if (upvalues.length === 0 && budget.deadlineMs === 0) {
			const cachedJit = rt.jitCache.get(env);
			if (cachedJit) {
				return cachedJit(env, thisArg, args);
			}
			rt.hotness++;
			if (rt.hotness >= this.hotThreshold) {
				const promoted = this.#tryPromoteJit(
					fnIndex,
					rt,
					fnIndex !== 0,
					env,
					compileJit,
				);
				if (promoted) {
					return promoted(env, thisArg, args);
				}
			}
		} else {
			rt.hotness++;
		}

		const localCount = fn.locals.length;
		const paramCount = fn.params.length;
		let localCells: UpvalueCell[] | null = null;
		let localVals: unknown[] | null = null;
		if (rt.needsUpvalueCells) {
			localCells = new Array<UpvalueCell>(localCount);
			for (let i = 0; i < localCount; i++) {
				localCells[i] = { value: i < paramCount ? args[i] : undefined };
			}
		} else {
			localVals = new Array<unknown>(localCount);
			for (let i = 0; i < localCount; i++) {
				localVals[i] = i < paramCount ? args[i] : undefined;
			}
		}

		const code = fn.code;
		const codeLen = code.length;
		const constants = fn.constants;
		const freeGlobals = fn.freeGlobals;
		const icSites = rt.icSites;
		const stack = new Array<unknown>(32);
		let sp = 0;
		let tryStack: number[] | null = null;
		let finallyStack: FinallyFrame[] | null = null;
		let pendingStack: PendingCompletion[] | null = null;
		let pc = 0;

		let envObjectResolved = false;
		let EnvObject: ObjectConstructor | null = null;
		let envArrayResolved = false;
		let EnvArray: ArrayConstructor | null = null;
		let closureWrapperResolved = false;
		let closureWrapper:
			| ((invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function)
			| null = null;
		let arrowWrapperResolved = false;
		let arrowWrapper:
			| ((invoke: (thisArg: unknown, args: unknown[]) => unknown) => Function)
			| null = null;

		for (;;) {
			try {
				while (pc < codeLen) {
					const op = code[pc++];
					switch (op) {
						case OP.PUSH_CONST: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							stack[sp++] = constants[idx];
							break;
						}
						case OP.PUSH_UNDEF:
							stack[sp++] = undefined;
							break;
						case OP.PUSH_NULL:
							stack[sp++] = null;
							break;
						case OP.PUSH_TRUE:
							stack[sp++] = true;
							break;
						case OP.PUSH_FALSE:
							stack[sp++] = false;
							break;
						case OP.POP:
							sp--;
							break;
						case OP.DUP:
							stack[sp] = stack[sp - 1];
							sp++;
							break;
						case OP.LOAD_LOCAL: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							stack[sp++] =
								localCells !== null ? localCells[idx].value : localVals![idx];
							break;
						}
						case OP.STORE_LOCAL: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							if (localCells !== null) localCells[idx].value = stack[sp - 1];
							else localVals![idx] = stack[sp - 1];
							break;
						}
						case OP.LOAD_UPVALUE: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							stack[sp++] = upvalues[idx].value;
							break;
						}
						case OP.STORE_UPVALUE: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							upvalues[idx].value = stack[sp - 1];
							break;
						}
						case OP.LOAD_GLOBAL: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							stack[sp++] = env[freeGlobals[idx]];
							break;
						}
						case OP.STORE_GLOBAL: {
							const idx = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							env[freeGlobals[idx]] = stack[sp - 1];
							break;
						}
						case OP.LOAD_THIS:
							stack[sp++] = thisArg;
							break;
						case OP.GET_PROP_IC: {
							const prop = constants[code[pc] | (code[pc + 1] << 8)] as string;
							const icSlot = code[pc + 2] | (code[pc + 3] << 8);
							pc += 4;
							const obj = stack[--sp];
							const cached = icSites[icSlot];
							if (
								cached !== null &&
								obj !== null &&
								obj !== undefined &&
								cached.prop === prop &&
								(typeof obj === 'object'
									? Object.getPrototypeOf(obj)
									: null) === cached.proto
							) {
								this.#icHits++;
								stack[sp++] = (obj as Record<string, unknown>)[prop];
							} else {
								stack[sp++] = this.#getPropWithICSlow(
									icSites,
									icSlot,
									obj,
									prop,
									env,
								);
							}
							break;
						}
						case OP.SET_PROP: {
							const prop = constants[code[pc] | (code[pc + 1] << 8)] as string;
							pc += 2;
							const val = stack[--sp];
							const obj = stack[--sp] as Record<string, unknown>;
							obj[prop] = val;
							stack[sp++] = val;
							break;
						}
						case OP.GET_ELEM: {
							const key = stack[--sp] as string | number;
							const obj = stack[--sp] as Record<string | number, unknown>;
							stack[sp++] = obj[key];
							break;
						}
						case OP.SET_ELEM: {
							const val = stack[--sp];
							const key = stack[--sp] as string | number;
							const obj = stack[--sp] as Record<string | number, unknown>;
							obj[key] = val;
							stack[sp++] = val;
							break;
						}
						case OP.MAKE_ARRAY: {
							const len = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							if (!envArrayResolved) {
								envArrayResolved = true;
								EnvArray =
									typeof env.Array === 'function'
										? (env.Array as ArrayConstructor)
										: null;
							}
							const arr: unknown[] = EnvArray
								? new EnvArray(len)
								: new Array<unknown>(len);
							for (let i = len - 1; i >= 0; i--) arr[i] = stack[--sp];
							stack[sp++] = arr;
							break;
						}
						case OP.MAKE_OBJECT: {
							const count = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							if (!envObjectResolved) {
								envObjectResolved = true;
								EnvObject =
									typeof env.Object === 'function'
										? (env.Object as ObjectConstructor)
										: null;
							}
							const obj: Record<string, unknown> = EnvObject
								? (new EnvObject() as Record<string, unknown>)
								: Object.create(null);
							const base = sp - (count << 1);
							for (let i = base; i < sp; i += 2) {
								obj[stack[i] as string] = stack[i + 1];
							}
							sp = base;
							stack[sp++] = obj;
							break;
						}
						case OP.MAKE_CLOSURE: {
							const c = constants[code[pc] | (code[pc + 1] << 8)] as {
								funcIndex: number;
							};
							pc += 2;
							const childFn = this.module.functions[c.funcIndex];
							const rawName = childFn.name;
							const isArrow = rawName.charCodeAt(0) === 65; // 'A'
							const fnName = rawName.slice(1);
							if (isArrow) {
								if (!arrowWrapperResolved) {
									arrowWrapperResolved = true;
									arrowWrapper = getRealmArrowWrapper(env);
								}
							} else if (!closureWrapperResolved) {
								closureWrapperResolved = true;
								closureWrapper = getRealmClosureWrapper(env);
							}
							const childUps = childFn.upvalues;
							const captured: UpvalueCell[] =
								childUps.length > 0
									? new Array<UpvalueCell>(childUps.length)
									: EMPTY_UPVALUES;
							for (let i = 0; i < childUps.length; i++) {
								const u = childUps[i];
								captured[i] = u.isLocal
									? localCells![u.index]
									: upvalues[u.index];
							}
							const fnIdx = c.funcIndex;
							const inv = (callThis: unknown, callArgs: unknown[]): unknown =>
								this.#invokeRuntime(
									fnIdx,
									env,
									callArgs,
									captured,
									callThis,
									budget,
									compileJit,
								);
							const closure = isArrow
								? arrowWrapper
									? arrowWrapper(inv)
									: (...callArgs: unknown[]): unknown =>
											inv(undefined, callArgs)
								: closureWrapper
									? closureWrapper(inv)
									: function (this: unknown, ...callArgs: unknown[]): unknown {
											return inv(this, callArgs);
										};
							if (fnName !== '') {
								Object.defineProperty(closure, 'name', {
									value: fnName,
									configurable: true,
								});
							}
							if (childFn.params.length > 0) {
								Object.defineProperty(closure, 'length', {
									value: childFn.params.length,
									configurable: true,
								});
							}
							stack[sp++] = closure;
							break;
						}
						case OP.ADD: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) + b;
							break;
						}
						case OP.SUB: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) - b;
							break;
						}
						case OP.MUL: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) * b;
							break;
						}
						case OP.DIV: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) / b;
							break;
						}
						case OP.MOD: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) % b;
							break;
						}
						case OP.POW: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) ** b;
							break;
						}
						case OP.BIT_AND: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) & b;
							break;
						}
						case OP.BIT_OR: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) | b;
							break;
						}
						case OP.BIT_XOR: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) ^ b;
							break;
						}
						case OP.SHL: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) << b;
							break;
						}
						case OP.SHR: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) >> b;
							break;
						}
						case OP.USHR: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) >>> b;
							break;
						}
						case OP.EQ: {
							const b = stack[--sp];
							// eslint-disable-next-line eqeqeq -- intentional JS abstract equality
							stack[sp - 1] = stack[sp - 1] == b;
							break;
						}
						case OP.NEQ: {
							const b = stack[--sp];
							// eslint-disable-next-line eqeqeq -- intentional JS abstract inequality
							stack[sp - 1] = stack[sp - 1] != b;
							break;
						}
						case OP.STRICT_EQ: {
							const b = stack[--sp];
							stack[sp - 1] = stack[sp - 1] === b;
							break;
						}
						case OP.STRICT_NEQ: {
							const b = stack[--sp];
							stack[sp - 1] = stack[sp - 1] !== b;
							break;
						}
						case OP.LT: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) < b;
							break;
						}
						case OP.LTE: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) <= b;
							break;
						}
						case OP.GT: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) > b;
							break;
						}
						case OP.GTE: {
							const b = stack[--sp] as number;
							stack[sp - 1] = (stack[sp - 1] as number) >= b;
							break;
						}
						case OP.IN: {
							const b = stack[--sp] as object;
							stack[sp - 1] = (stack[sp - 1] as PropertyKey) in b;
							break;
						}
						case OP.INSTANCEOF: {
							const b = stack[--sp] as new (...a: unknown[]) => unknown;
							stack[sp - 1] = stack[sp - 1] instanceof b;
							break;
						}
						case OP.NEG:
							stack[sp - 1] = -(stack[sp - 1] as number);
							break;
						case OP.POS:
							stack[sp - 1] = +(stack[sp - 1] as number);
							break;
						case OP.NOT:
							stack[sp - 1] = !stack[sp - 1];
							break;
						case OP.BIT_NOT:
							stack[sp - 1] = ~(stack[sp - 1] as number);
							break;
						case OP.TYPEOF:
							stack[sp - 1] = typeof stack[sp - 1];
							break;
						case OP.JUMP:
							pc =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							break;
						case OP.JUMP_IF_FALSE: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							pc += 4;
							if (!stack[--sp]) pc = target;
							break;
						}
						case OP.JUMP_IF_TRUE: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							pc += 4;
							if (stack[--sp]) pc = target;
							break;
						}
						case OP.JUMP_IF_NOT_NULLISH: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							pc += 4;
							const v = stack[--sp];
							if (v !== null && v !== undefined) pc = target;
							break;
						}
						case OP.LOOP_BACKEDGE: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							const steps = ++budget.steps;
							if (
								steps > budget.maxSteps ||
								(budget.deadlineMs > 0 && (steps & 0x3ff) === 0)
							) {
								this.#checkBudgetSlow(budget, env);
							}
							rt.hotness++;
							if (
								upvalues.length === 0 &&
								budget.deadlineMs === 0 &&
								rt.hotness === this.hotThreshold
							) {
								this.#tryPromoteJit(
									fnIndex,
									rt,
									fnIndex !== 0,
									env,
									compileJit,
								);
							}
							pc = target;
							break;
						}
						case OP.CALL: {
							const steps = ++budget.steps;
							if (
								steps > budget.maxSteps ||
								(budget.deadlineMs > 0 && (steps & 0x3ff) === 0)
							) {
								this.#checkBudgetSlow(budget, env);
							}
							const argc = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							if (argc === 0) {
								const callee = stack[--sp] as () => unknown;
								if (typeof callee !== 'function') {
									throw this.#makeTypeError(env, 'Callee is not a function');
								}
								stack[sp++] = callee.call(undefined);
							} else if (argc === 1) {
								const a0 = stack[--sp];
								const callee = stack[--sp] as (x: unknown) => unknown;
								if (typeof callee !== 'function') {
									throw this.#makeTypeError(env, 'Callee is not a function');
								}
								stack[sp++] = callee.call(undefined, a0);
							} else if (argc === 2) {
								const a1 = stack[--sp];
								const a0 = stack[--sp];
								const callee = stack[--sp] as (
									x: unknown,
									y: unknown,
								) => unknown;
								if (typeof callee !== 'function') {
									throw this.#makeTypeError(env, 'Callee is not a function');
								}
								stack[sp++] = callee.call(undefined, a0, a1);
							} else {
								const callArgs = new Array<unknown>(argc);
								for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack[--sp];
								const callee = stack[--sp] as (...a: unknown[]) => unknown;
								if (typeof callee !== 'function') {
									throw this.#makeTypeError(env, 'Callee is not a function');
								}
								stack[sp++] = Reflect.apply(callee, undefined, callArgs);
							}
							break;
						}
						case OP.CALL_ELEM: {
							const steps = ++budget.steps;
							if (
								steps > budget.maxSteps ||
								(budget.deadlineMs > 0 && (steps & 0x3ff) === 0)
							) {
								this.#checkBudgetSlow(budget, env);
							}
							const argc = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							const callArgs = argc > 0 ? new Array<unknown>(argc) : EMPTY_ARGS;
							for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack[--sp];
							const key = stack[--sp] as string | number | symbol;
							const recv = stack[--sp];
							if (recv === null || recv === undefined) {
								throw this.#makeTypeError(
									env,
									`Cannot read properties of ${String(recv)} (reading '${String(key)}')`,
								);
							}
							const callee = (recv as Record<PropertyKey, unknown>)[key];
							if (typeof callee !== 'function') {
								throw this.#makeTypeError(
									env,
									`${String(key)} is not a function`,
								);
							}
							stack[sp++] =
								argc === 0
									? (callee as () => unknown).call(recv)
									: Reflect.apply(callee, recv, callArgs);
							break;
						}
						case OP.CALL_METHOD: {
							const steps = ++budget.steps;
							if (
								steps > budget.maxSteps ||
								(budget.deadlineMs > 0 && (steps & 0x3ff) === 0)
							) {
								this.#checkBudgetSlow(budget, env);
							}
							const prop = constants[code[pc] | (code[pc + 1] << 8)] as string;
							const icSlot = code[pc + 2] | (code[pc + 3] << 8);
							const argc = code[pc + 4] | (code[pc + 5] << 8);
							pc += 6;
							if (argc === 0) {
								const obj = stack[--sp];
								const cached = icSites[icSlot];
								const method =
									cached !== null &&
									obj !== null &&
									obj !== undefined &&
									cached.prop === prop &&
									(typeof obj === 'object'
										? Object.getPrototypeOf(obj)
										: null) === cached.proto
										? (this.#icHits++, (obj as Record<string, unknown>)[prop])
										: this.#getPropWithICSlow(icSites, icSlot, obj, prop, env);
								if (typeof method !== 'function') {
									throw this.#makeTypeError(env, `${prop} is not a function`);
								}
								stack[sp++] = (method as () => unknown).call(obj);
							} else if (argc === 1) {
								const a0 = stack[--sp];
								const obj = stack[--sp];
								const cached = icSites[icSlot];
								const method =
									cached !== null &&
									obj !== null &&
									obj !== undefined &&
									cached.prop === prop &&
									(typeof obj === 'object'
										? Object.getPrototypeOf(obj)
										: null) === cached.proto
										? (this.#icHits++, (obj as Record<string, unknown>)[prop])
										: this.#getPropWithICSlow(icSites, icSlot, obj, prop, env);
								if (typeof method !== 'function') {
									throw this.#makeTypeError(env, `${prop} is not a function`);
								}
								stack[sp++] = (method as (x: unknown) => unknown).call(obj, a0);
							} else {
								const callArgs = new Array<unknown>(argc);
								for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack[--sp];
								const obj = stack[--sp];
								const cached = icSites[icSlot];
								const method =
									cached !== null &&
									obj !== null &&
									obj !== undefined &&
									cached.prop === prop &&
									(typeof obj === 'object'
										? Object.getPrototypeOf(obj)
										: null) === cached.proto
										? (this.#icHits++, (obj as Record<string, unknown>)[prop])
										: this.#getPropWithICSlow(icSites, icSlot, obj, prop, env);
								if (typeof method !== 'function') {
									throw this.#makeTypeError(env, `${prop} is not a function`);
								}
								stack[sp++] = Reflect.apply(method, obj, callArgs);
							}
							break;
						}
						case OP.CONSTRUCT: {
							const steps = ++budget.steps;
							if (
								steps > budget.maxSteps ||
								(budget.deadlineMs > 0 && (steps & 0x3ff) === 0)
							) {
								this.#checkBudgetSlow(budget, env);
							}
							const argc = code[pc] | (code[pc + 1] << 8);
							pc += 2;
							const callArgs = new Array<unknown>(argc);
							for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack[--sp];
							const ctor = stack[--sp] as new (...a: unknown[]) => unknown;
							stack[sp++] = Reflect.construct(ctor, callArgs);
							break;
						}
						case OP.RETURN: {
							const retVal = stack[--sp];
							if (finallyStack !== null && finallyStack.length > 0) {
								const ff = finallyStack.pop()!;
								if (tryStack !== null) {
									while (tryStack.length > ff.tryDepth) tryStack.pop();
								}
								if (pendingStack === null) pendingStack = [];
								pendingStack.push({ kind: 'return', value: retVal });
								pc = ff.pc;
								break;
							}
							return retVal;
						}
						case OP.THROW:
							throw stack[--sp];
						case OP.TRY_ENTER: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							pc += 4;
							if (tryStack === null) tryStack = [];
							tryStack.push(target);
							break;
						}
						case OP.TRY_EXIT:
							tryStack?.pop();
							break;
						case OP.FINALLY_ENTER: {
							const target =
								code[pc] |
								(code[pc + 1] << 8) |
								(code[pc + 2] << 16) |
								(code[pc + 3] << 24);
							pc += 4;
							if (finallyStack === null) finallyStack = [];
							finallyStack.push({
								pc: target,
								tryDepth: tryStack !== null ? tryStack.length : 0,
							});
							break;
						}
						case OP.FINALLY_EXIT:
							finallyStack?.pop();
							if (pendingStack === null) pendingStack = [];
							pendingStack.push({ kind: 'normal' });
							break;
						case OP.FINALLY_END: {
							const pending = pendingStack?.pop();
							if (pending) {
								if (pending.kind === 'return') {
									if (finallyStack !== null && finallyStack.length > 0) {
										const ff = finallyStack.pop()!;
										if (tryStack !== null) {
											while (tryStack.length > ff.tryDepth) tryStack.pop();
										}
										pendingStack!.push(pending);
										pc = ff.pc;
									} else {
										return pending.value;
									}
								} else if (pending.kind === 'throw') {
									throw pending.value;
								}
							}
							break;
						}
						case OP.HALT:
							return sp > 0 ? stack[--sp] : undefined;
						default:
							throw new Error(`Unknown ESTG opcode 0x${op.toString(16)}`);
					}
				}
				return sp > 0 ? stack[--sp] : undefined;
			} catch (err) {
				const topFinally =
					finallyStack !== null && finallyStack.length > 0
						? finallyStack[finallyStack.length - 1]
						: null;
				if (
					tryStack !== null &&
					tryStack.length > 0 &&
					(!topFinally || tryStack.length > topFinally.tryDepth)
				) {
					pc = tryStack.pop()!;
					stack[sp++] = err;
				} else if (topFinally) {
					finallyStack!.pop();
					if (pendingStack === null) pendingStack = [];
					pendingStack.push({ kind: 'throw', value: err });
					pc = topFinally.pc;
				} else {
					throw err;
				}
			}
		}
	}
}
