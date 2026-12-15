// Real JavaScript bytecode compiler, AOT optimizer, ESTG v1 binary cachedData
// serializer, Tier 1 stack VM with per-site Inline Caches, and Tier 2 JIT
// promotion for StompRealm and StompVM.
//
// Zero external dependencies, zero import-time side effects, tree-shakeable,
// and works identically in Node, browsers, Workers, and strict-CSP environments.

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

// ---- Pure-JS Synchronous SHA-256 & Checksum ----------------------------------

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
	0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
	0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
	0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
	0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
	0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function sha256Bytes(input: string | Uint8Array): Uint8Array {
	const data = typeof input === 'string' ? textEncoder.encode(input) : input;
	const bitLen = data.length * 8;
	const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
	const buf = new Uint8Array(paddedLen);
	buf.set(data, 0);
	buf[data.length] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);
	for (let off = 0; off < paddedLen; off += 64) {
		for (let i = 0; i < 16; i++) {
			w[i] = view.getUint32(off + i * 4, false);
		}
		for (let i = 16; i < 64; i++) {
			const w15 = w[i - 15];
			const w2 = w[i - 2];
			const s0 =
				((w15 >>> 7) | (w15 << 25)) ^
				((w15 >>> 18) | (w15 << 14)) ^
				(w15 >>> 3);
			const s1 =
				((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;

		for (let i = 0; i < 64; i++) {
			const S1 =
				((e >>> 6) | (e << 26)) ^
				((e >>> 11) | (e << 21)) ^
				((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 =
				((a >>> 2) | (a << 30)) ^
				((a >>> 13) | (a << 19)) ^
				((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;

			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}

		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}

	const out = new Uint8Array(32);
	const outView = new DataView(out.buffer);
	outView.setUint32(0, h0, false);
	outView.setUint32(4, h1, false);
	outView.setUint32(8, h2, false);
	outView.setUint32(12, h3, false);
	outView.setUint32(16, h4, false);
	outView.setUint32(20, h5, false);
	outView.setUint32(24, h6, false);
	outView.setUint32(28, h7, false);
	return out;
}

function fnv32(bytes: Uint8Array): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) {
		h ^= bytes[i];
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
	return diff === 0;
}

// ---- Lexer & Recursive-Descent JS Parser -------------------------------------

type TokKind = 'num' | 'str' | 'ident' | 'punc' | 'eof';

interface Token {
	kind: TokKind;
	val: string;
	line: number;
	col: number;
}

const MULTI_PUNCS = [
	'>>>=',
	'===',
	'!==',
	'>>>',
	'**=',
	'<<=',
	'>>=',
	'==',
	'!=',
	'<=',
	'>=',
	'&&',
	'||',
	'??',
	'=>',
	'++',
	'--',
	'**',
	'<<',
	'>>',
	'+=',
	'-=',
	'*=',
	'/=',
	'%=',
];

function tokenize(src: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	let line = 1;
	let col = 1;
	const n = src.length;

	while (i < n) {
		const ch = src[i];
		if (ch === ' ' || ch === '\t' || ch === '\r') {
			i++;
			col++;
			continue;
		}
		if (ch === '\n') {
			i++;
			line++;
			col = 1;
			continue;
		}
		// Line comment
		if (ch === '/' && src[i + 1] === '/') {
			i += 2;
			col += 2;
			while (i < n && src[i] !== '\n') {
				i++;
				col++;
			}
			continue;
		}
		// Block comment
		if (ch === '/' && src[i + 1] === '*') {
			i += 2;
			col += 2;
			while (i + 1 < n && !(src[i] === '*' && src[i + 1] === '/')) {
				if (src[i] === '\n') {
					line++;
					col = 1;
				} else {
					col++;
				}
				i++;
			}
			i += 2;
			col += 2;
			continue;
		}
		// String literal
		if (ch === '"' || ch === "'") {
			const startLine = line;
			const startCol = col;
			const quote = ch;
			i++;
			col++;
			let out = '';
			while (i < n && src[i] !== quote) {
				if (src[i] === '\\' && i + 1 < n) {
					const esc = src[i + 1];
					if (esc === 'n') out += '\n';
					else if (esc === 'r') out += '\r';
					else if (esc === 't') out += '\t';
					else if (esc === '0') out += '\0';
					else out += esc;
					i += 2;
					col += 2;
				} else {
					out += src[i];
					i++;
					col++;
				}
			}
			if (i >= n)
				throw new SyntaxError(
					`Unterminated string at ${startLine}:${startCol}`,
				);
			i++;
			col++;
			tokens.push({ kind: 'str', val: out, line: startLine, col: startCol });
			continue;
		}
		// Number literal
		if (
			(ch >= '0' && ch <= '9') ||
			(ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')
		) {
			const startLine = line;
			const startCol = col;
			const start = i;
			if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
				i += 2;
				col += 2;
				while (i < n && /[0-9a-fA-F]/.test(src[i])) {
					i++;
					col++;
				}
			} else {
				while (i < n && src[i] >= '0' && src[i] <= '9') {
					i++;
					col++;
				}
				if (src[i] === '.') {
					i++;
					col++;
					while (i < n && src[i] >= '0' && src[i] <= '9') {
						i++;
						col++;
					}
				}
				if (src[i] === 'e' || src[i] === 'E') {
					i++;
					col++;
					if (src[i] === '+' || src[i] === '-') {
						i++;
						col++;
					}
					while (i < n && src[i] >= '0' && src[i] <= '9') {
						i++;
						col++;
					}
				}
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
		if (/[A-Za-z_$]/.test(ch)) {
			const startLine = line;
			const startCol = col;
			const start = i;
			i++;
			col++;
			while (i < n && /[A-Za-z0-9_$]/.test(src[i])) {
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
		// Multi-char punctuators
		let matched: string | null = null;
		for (const p of MULTI_PUNCS) {
			if (src.startsWith(p, i)) {
				matched = p;
				break;
			}
		}
		if (matched) {
			tokens.push({ kind: 'punc', val: matched, line, col });
			i += matched.length;
			col += matched.length;
			continue;
		}
		// Single-char punctuator
		if ('+-*/%&|^~!<>?:=.,;()[]{}'.includes(ch)) {
			tokens.push({ kind: 'punc', val: ch, line, col });
			i++;
			col++;
			continue;
		}
		throw new SyntaxError(`Unsupported token "${ch}" at ${line}:${col}`);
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
			return {
				type: 'Function',
				name: null,
				params,
				body: block.type === 'Block' ? block.body : [],
				line: t.line,
				col: t.col,
			};
		}
		const expr = this.parseAssign();
		return {
			type: 'Function',
			name: null,
			params,
			body: [{ type: 'Return', arg: expr, line: t.line, col: t.col }],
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
		while (this.matchPunc('??')) {
			const right = this.parseOr();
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
		if (t.kind === 'punc' && (t.val === '++' || t.val === '--')) {
			this.next();
			const arg = this.parsePostfix();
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
		case 'Assign':
			return {
				...expr,
				left: optimizeExpr(expr.left, c),
				right: optimizeExpr(expr.right, c),
			};
		case 'Update':
			return { ...expr, arg: optimizeExpr(expr.arg, c) };
		case 'Member':
			return {
				...expr,
				obj: optimizeExpr(expr.obj, c),
				prop: optimizeExpr(expr.prop, c),
			};
		case 'Call':
			return {
				...expr,
				callee: optimizeExpr(expr.callee, c),
				args: expr.args.map((a) => optimizeExpr(a, c)),
			};
		case 'Array':
			return {
				...expr,
				elements: expr.elements.map((e) => optimizeExpr(e, c)),
			};
		case 'Object':
			return {
				...expr,
				props: expr.props.map((p) => ({
					key: p.key,
					value: optimizeExpr(p.value, c),
				})),
			};
		case 'Function':
			return { ...expr, body: optimizeStmtList(expr.body, c) };
	}
}

function optimizeStmt(stmt: Stmt, c: AOTCounters): Stmt {
	switch (stmt.type) {
		case 'Empty':
		case 'Break':
		case 'Continue':
			return stmt;
		case 'ExprStmt':
			return { ...stmt, expr: optimizeExpr(stmt.expr, c) };
		case 'VarDecl':
			return {
				...stmt,
				decls: stmt.decls.map((d) => ({
					name: d.name,
					init: d.init ? optimizeExpr(d.init, c) : null,
				})),
			};
		case 'Block':
			return { ...stmt, body: optimizeStmtList(stmt.body, c) };
		case 'If': {
			const test = optimizeExpr(stmt.test, c);
			if (test.type === 'Literal') {
				c.deadBranchesEliminated++;
				if (test.value) return optimizeStmt(stmt.cons, c);
				return stmt.alt
					? optimizeStmt(stmt.alt, c)
					: { type: 'Empty', line: stmt.line, col: stmt.col };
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
			if (test.type === 'Literal' && !test.value) {
				c.deadBranchesEliminated++;
				return { type: 'Empty', line: stmt.line, col: stmt.col };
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
				return init && 'type' in init && init.type === 'VarDecl'
					? (init as Stmt)
					: { type: 'Empty', line: stmt.line, col: stmt.col };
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
				c.deadBranchesEliminated += list.length - 1 - i;
			}
			break;
		}
	}
	return out;
}

// ---- AOT JS Printer (for Tier 2 JIT Promotion with Free Globals Lowered) -----

function emitJitExpr(expr: Expr, locals: Set<string>): string {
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
			return JSON.stringify(v);
		}
		case 'Ident':
			if (expr.name === 'this') return 'this';
			return locals.has(expr.name)
				? expr.name
				: `__stomp_env__[${JSON.stringify(expr.name)}]`;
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
			const args = expr.args.map((a) => emitJitExpr(a, locals)).join(', ');
			return `${expr.isNew ? 'new ' : ''}${emitJitExpr(expr.callee, locals)}(${args})`;
		}
		case 'Array':
			return `[${expr.elements.map((e) => emitJitExpr(e, locals)).join(', ')}]`;
		case 'Object':
			return `({${expr.props.map((p) => `${JSON.stringify(p.key)}: ${emitJitExpr(p.value, locals)}`).join(', ')}})`;
		case 'Function': {
			const innerLocals = new Set(locals);
			if (expr.name) innerLocals.add(expr.name);
			for (const p of expr.params) innerLocals.add(p);
			collectDeclaredLocals(expr.body, innerLocals);
			return `(function ${expr.name ?? ''}(${expr.params.join(', ')}) { ${expr.body.map((s) => emitJitStmt(s, innerLocals)).join(' ')} })`;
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

function emitJitStmt(
	stmt: Stmt,
	locals: Set<string>,
	isTopLevel = false,
): string {
	switch (stmt.type) {
		case 'Empty':
			return ';';
		case 'ExprStmt':
			return `${emitJitExpr(stmt.expr, locals)};`;
		case 'VarDecl':
			if (isTopLevel && stmt.kind === 'var') {
				return stmt.decls
					.map(
						(d) =>
							`__stomp_env__[${JSON.stringify(d.name)}] = ${d.init ? emitJitExpr(d.init, locals) : 'undefined'};`,
					)
					.join(' ');
			}
			return `${stmt.kind} ${stmt.decls.map((d) => (d.init ? `${d.name} = ${emitJitExpr(d.init, locals)}` : d.name)).join(', ')};`;
		case 'Block':
			return `{ ${stmt.body.map((s) => emitJitStmt(s, locals, isTopLevel)).join(' ')} }`;
		case 'If':
			return `if (${emitJitExpr(stmt.test, locals)}) ${emitJitStmt(stmt.cons, locals, isTopLevel)}${stmt.alt ? ` else ${emitJitStmt(stmt.alt, locals, isTopLevel)}` : ''}`;
		case 'While':
			return `while (${emitJitExpr(stmt.test, locals)}) ${emitJitStmt(stmt.body, locals, isTopLevel)}`;
		case 'For': {
			const init = stmt.init
				? stmt.init.type === 'VarDecl'
					? emitJitStmt(stmt.init, locals, isTopLevel).slice(0, -1)
					: emitJitExpr(stmt.init as Expr, locals)
				: '';
			const test = stmt.test ? emitJitExpr(stmt.test, locals) : '';
			const update = stmt.update ? emitJitExpr(stmt.update, locals) : '';
			return `for (${init}; ${test}; ${update}) ${emitJitStmt(stmt.body, locals, isTopLevel)}`;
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
			const b = stmt.block.map((s) => emitJitStmt(s, locals)).join(' ');
			const h = stmt.handlerBody
				? ` catch ${stmt.handlerParam ? `(${stmt.handlerParam})` : ''} { ${stmt.handlerBody.map((s) => emitJitStmt(s, locals)).join(' ')} }`
				: '';
			const f = stmt.finalizer
				? ` finally { ${stmt.finalizer.map((s) => emitJitStmt(s, locals)).join(' ')} }`
				: '';
			return `try { ${b} }${h}${f}`;
		}
		case 'FuncDecl': {
			const inner = new Set(locals);
			inner.add(stmt.name);
			for (const p of stmt.params) inner.add(p);
			collectDeclaredLocals(stmt.body, inner);
			if (isTopLevel) {
				return `__stomp_env__[${JSON.stringify(stmt.name)}] = function ${stmt.name}(${stmt.params.join(', ')}) { ${stmt.body.map((s) => emitJitStmt(s, inner)).join(' ')} };`;
			}
			return `function ${stmt.name}(${stmt.params.join(', ')}) { ${stmt.body.map((s) => emitJitStmt(s, inner)).join(' ')} }`;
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
}

class FnCompiler {
	readonly locals: string[] = [];
	readonly upvalues: UpvalueDescriptor[] = [];
	readonly freeGlobals: string[] = [];
	readonly constants: ConstantValue[] = [];
	readonly bytes: number[] = [];
	readonly sourceMap: Array<[number, number, number]> = [];
	icSiteCount = 0;
	private readonly loops: LoopContext[] = [];

	constructor(
		readonly name: string,
		readonly params: string[],
		readonly parent: FnCompiler | null,
		readonly moduleFns: FunctionBytecode[],
		readonly isTopLevel: boolean,
	) {
		for (const p of params) this.locals.push(p);
	}

	private addConst(val: ConstantValue): number {
		for (let i = 0; i < this.constants.length; i++) {
			const cur = this.constants[i];
			if (Object.is(cur, val)) return i;
		}
		this.constants.push(val);
		return this.constants.length - 1;
	}

	private addGlobal(name: string): number {
		const idx = this.freeGlobals.indexOf(name);
		if (idx !== -1) return idx;
		this.freeGlobals.push(name);
		return this.freeGlobals.length - 1;
	}

	private resolveLocal(name: string): number {
		return this.locals.indexOf(name);
	}

	private resolveUpvalue(name: string): number {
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
		for (let i = 0; i < this.upvalues.length; i++) {
			if (
				this.upvalues[i].isLocal === isLocal &&
				this.upvalues[i].index === index
			) {
				return i;
			}
		}
		this.upvalues.push({ isLocal, index });
		return this.upvalues.length - 1;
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
		const existing = this.locals.indexOf(name);
		if (existing !== -1) return existing;
		this.locals.push(name);
		return this.locals.length - 1;
	}

	compileBody(stmts: Stmt[]): void {
		// Hoist function declarations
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
			this.compileStmt(s);
		}
		this.emit(OP.PUSH_UNDEF);
		this.emit(OP.RETURN);
	}

	private compileStmt(stmt: Stmt): void {
		switch (stmt.type) {
			case 'Empty':
			case 'FuncDecl':
				return;
			case 'ExprStmt':
				this.compileExpr(stmt.expr);
				this.emit(OP.POP);
				return;
			case 'VarDecl':
				for (const d of stmt.decls) {
					if (this.isTopLevel && stmt.kind === 'var') {
						const gIdx = this.addGlobal(d.name);
						if (d.init) this.compileExpr(d.init);
						else this.emit(OP.PUSH_UNDEF);
						this.emit(OP.STORE_GLOBAL, stmt.line, stmt.col);
						this.emitU16(gIdx);
						this.emit(OP.POP);
					} else {
						const lIdx = this.declareLocal(d.name);
						if (d.init) this.compileExpr(d.init);
						else this.emit(OP.PUSH_UNDEF);
						this.emit(OP.STORE_LOCAL, stmt.line, stmt.col);
						this.emitU16(lIdx);
						this.emit(OP.POP);
					}
				}
				return;
			case 'Block':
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
				this.emit(OP.JUMP, stmt.line, stmt.col);
				loop.breakPatches.push(this.emitI32Placeholder());
				return;
			}
			case 'Continue': {
				const loop = this.loops[this.loops.length - 1];
				if (!loop) throw new SyntaxError('Illegal continue statement');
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
				let finallyPatch = -1;
				if (stmt.finalizer) {
					this.emit(OP.FINALLY_ENTER, stmt.line, stmt.col);
					finallyPatch = this.emitI32Placeholder();
				}
				if (stmt.handlerBody) {
					this.emit(OP.TRY_ENTER, stmt.line, stmt.col);
					const catchPatch = this.emitI32Placeholder();
					for (const s of stmt.block) this.compileStmt(s);
					this.emit(OP.TRY_EXIT);
					this.emit(OP.JUMP);
					const afterCatch = this.emitI32Placeholder();
					this.patchI32(catchPatch, this.bytes.length);
					if (stmt.handlerParam) {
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
	): void {
		const fnIdx = this.moduleFns.length;
		// Reserve slot before compiling nested functions
		this.moduleFns.push(null as unknown as FunctionBytecode);
		const child = new FnCompiler(
			name ?? '<anonymous>',
			params,
			this,
			this.moduleFns,
			false,
		);
		child.compileBody(body);
		const localSet = new Set<string>(params);
		collectDeclaredLocals(body, localSet);
		const jitSource = `return function ${name ?? ''}(${params.join(', ')}) { ${body.map((s) => emitJitStmt(s, localSet)).join(' ')} };`;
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
				const opMap: Record<string, number> = {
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
				this.emit(opMap[expr.op], expr.line, expr.col);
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
							this.emit(OP.STORE_LOCAL, expr.line, expr.col);
							this.emitU16(lIdx);
							return;
						}
						const uIdx = this.resolveUpvalue(target.name);
						if (uIdx !== -1) {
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
					this.compileExpr(expr.left.obj);
					if (expr.left.computed) {
						this.compileExpr(expr.left.prop);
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
						this.emit(OP.SET_ELEM, expr.line, expr.col);
					} else {
						const propName = (expr.left.prop as { value: string }).value;
						const cIdx = this.addConst(propName);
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
				if (!expr.prefix) this.emit(OP.DUP);
				const oneIdx = this.addConst(1);
				this.emit(OP.PUSH_CONST);
				this.emitU16(oneIdx);
				this.emit(expr.op === '++' ? OP.ADD : OP.SUB, expr.line, expr.col);
				const lIdx = this.resolveLocal(expr.arg.name);
				if (lIdx !== -1) {
					this.emit(OP.STORE_LOCAL);
					this.emitU16(lIdx);
				} else {
					const uIdx = this.resolveUpvalue(expr.arg.name);
					if (uIdx !== -1) {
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
					expr.callee.type === 'Member' &&
					!expr.callee.computed
				) {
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
					this.compileExpr(p.value);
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
				);
				return;
		}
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
	top.compileBody(optAst);

	const topLocals = new Set<string>();
	for (const s of optAst) {
		if (s.type === 'VarDecl' && s.kind !== 'var') {
			for (const d of s.decls) topLocals.add(d.name);
		}
	}
	const last = optAst[optAst.length - 1];
	let jitSource: string;
	if (last && last.type === 'ExprStmt') {
		const prefix = optAst
			.slice(0, -1)
			.map((s) => emitJitStmt(s, topLocals, true))
			.join(' ');
		jitSource = `${prefix} return (${emitJitExpr(last.expr, topLocals)});`;
	} else {
		jitSource = optAst.map((s) => emitJitStmt(s, topLocals, true)).join(' ');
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

class BinWriter {
	private chunks: Uint8Array[] = [];
	private total = 0;

	u8(v: number): void {
		this.push(new Uint8Array([v & 0xff]));
	}

	u32(v: number): void {
		const b = new Uint8Array(4);
		new DataView(b.buffer).setUint32(0, v >>> 0, true);
		this.push(b);
	}

	f64(v: number): void {
		const b = new Uint8Array(8);
		new DataView(b.buffer).setFloat64(0, v, true);
		this.push(b);
	}

	bytes(arr: Uint8Array): void {
		this.u32(arr.length);
		this.push(arr);
	}

	str(s: string): void {
		this.bytes(textEncoder.encode(s));
	}

	private push(b: Uint8Array): void {
		this.chunks.push(b);
		this.total += b.length;
	}

	finish(): Uint8Array {
		const out = new Uint8Array(this.total);
		let off = 0;
		for (const c of this.chunks) {
			out.set(c, off);
			off += c.length;
		}
		return out;
	}
}

class BinReader {
	private pos = 0;
	private readonly view: DataView;
	constructor(private readonly buf: Uint8Array) {
		this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}

	u8(): number {
		if (this.pos + 1 > this.buf.length) throw new RangeError('ESTG truncated');
		return this.buf[this.pos++];
	}

	u32(): number {
		if (this.pos + 4 > this.buf.length) throw new RangeError('ESTG truncated');
		const v = this.view.getUint32(this.pos, true);
		this.pos += 4;
		return v;
	}

	f64(): number {
		if (this.pos + 8 > this.buf.length) throw new RangeError('ESTG truncated');
		const v = this.view.getFloat64(this.pos, true);
		this.pos += 8;
		return v;
	}

	bytes(): Uint8Array {
		const len = this.u32();
		if (this.pos + len > this.buf.length)
			throw new RangeError('ESTG truncated');
		const out = this.buf.slice(this.pos, this.pos + len);
		this.pos += len;
		return out;
	}

	str(): string {
		return textDecoder.decode(this.bytes());
	}
}

export function serializeEstg(mod: CompiledBytecodeModule): Uint8Array {
	const w = new BinWriter();
	w.str(mod.filename);
	w.u32(mod.aot.originalOps);
	w.u32(mod.aot.optimizedOps);
	w.u32(mod.aot.foldedConstants);
	w.u32(mod.aot.deadBranchesEliminated);
	w.u32(mod.aot.peepholeEliminated);

	w.u32(mod.functions.length);
	for (const fn of mod.functions) {
		w.str(fn.name);
		w.u32(fn.params.length);
		for (const p of fn.params) w.str(p);
		w.u32(fn.locals.length);
		for (const l of fn.locals) w.str(l);
		w.u32(fn.upvalues.length);
		for (const u of fn.upvalues) {
			w.u8(u.isLocal ? 1 : 0);
			w.u32(u.index);
		}
		w.u32(fn.freeGlobals.length);
		for (const g of fn.freeGlobals) w.str(g);
		w.u32(fn.constants.length);
		for (const c of fn.constants) {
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
		w.u32(fn.sourceMap.length);
		for (const [pc, line, col] of fn.sourceMap) {
			w.u32(pc);
			w.u32(line);
			w.u32(col);
		}
		w.str(fn.jitSource);
	}

	if (mod.v8CachedData && mod.v8CachedData.length > 0) {
		w.bytes(mod.v8CachedData);
	}

	const rawPayload = w.finish();
	// Append 4-byte FNV32 integrity trailer to payload for tamper detection.
	const payload = new Uint8Array(rawPayload.length + 4);
	payload.set(rawPayload, 0);
	new DataView(payload.buffer).setUint32(
		rawPayload.length,
		fnv32(rawPayload),
		true,
	);

	const out = new Uint8Array(ESTG_HEADER_BYTES + payload.length);
	out.set(ESTG_MAGIC, 0);
	const view = new DataView(out.buffer);
	view.setUint32(4, ESTG_VERSION, true);
	let flags = IR_FLAG_HAS_AOT_HEADER | ESTG_FLAG_HAS_BYTECODE;
	if (mod.v8CachedData && mod.v8CachedData.length > 0) {
		flags |= ESTG_FLAG_HAS_V8_CACHE;
	}
	view.setUint32(8, flags, true);
	view.setUint32(12, payload.length, true);
	const srcByteLen = mod.sourceByteLen ?? 0;
	view.setUint32(16, srcByteLen >>> 0, true);
	view.setUint32(20, Math.floor(srcByteLen / 0x100000000) >>> 0, true);
	out.set(mod.sourceHash, 24);
	out.set(payload, ESTG_HEADER_BYTES);
	return out;
}

export function deserializeEstg(
	raw: Uint8Array | ArrayBuffer,
	expectedSource: string,
): CompiledBytecodeModule | null {
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	if (bytes.length < ESTG_HEADER_BYTES) return null;
	if (
		bytes[0] !== ESTG_MAGIC[0] ||
		bytes[1] !== ESTG_MAGIC[1] ||
		bytes[2] !== ESTG_MAGIC[2] ||
		bytes[3] !== ESTG_MAGIC[3]
	) {
		return null;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = view.getUint32(4, true);
	if (version !== ESTG_VERSION) return null;
	const flags = view.getUint32(8, true);
	const payloadLen = view.getUint32(12, true);
	if (payloadLen !== bytes.length - ESTG_HEADER_BYTES) return null;

	const expectedBytes = textEncoder.encode(expectedSource);
	const storedLenLo = view.getUint32(16, true);
	const storedLenHi = view.getUint32(20, true);
	const storedSourceLen = storedLenHi * 0x100000000 + storedLenLo;
	if (storedSourceLen !== expectedBytes.length) return null;

	const expectedHash = sha256Bytes(expectedBytes);
	const storedHash = bytes.subarray(24, 56);
	if (!bytesEqual(expectedHash, storedHash)) return null;

	// If produced by external estrogen-wasm compile_to_ir (without our bytecode
	// flag), O(1) header validation succeeded; compile bytecode lazily on top.
	if ((flags & ESTG_FLAG_HAS_BYTECODE) === 0) {
		return compileToBytecode(expectedSource);
	}

	if (payloadLen < 4) return null;
	const fullPayload = bytes.subarray(ESTG_HEADER_BYTES);
	const rawPayload = fullPayload.subarray(0, payloadLen - 4);
	const storedChecksum = new DataView(
		fullPayload.buffer,
		fullPayload.byteOffset + payloadLen - 4,
		4,
	).getUint32(0, true);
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
		const functions: FunctionBytecode[] = [];
		for (let f = 0; f < fnCount; f++) {
			const name = r.str();
			const paramCount = r.u32();
			if (paramCount > 4096) return null;
			const params: string[] = [];
			for (let i = 0; i < paramCount; i++) params.push(r.str());
			const localCount = r.u32();
			if (localCount > 65536 || localCount < paramCount) return null;
			const locals: string[] = [];
			for (let i = 0; i < localCount; i++) locals.push(r.str());
			const upCount = r.u32();
			if (upCount > 65536) return null;
			const upvalues: UpvalueDescriptor[] = [];
			for (let i = 0; i < upCount; i++) {
				upvalues.push({ isLocal: r.u8() === 1, index: r.u32() });
			}
			const gCount = r.u32();
			if (gCount > 65536) return null;
			const freeGlobals: string[] = [];
			for (let i = 0; i < gCount; i++) freeGlobals.push(r.str());
			const cCount = r.u32();
			if (cCount > 65536) return null;
			const constants: ConstantValue[] = [];
			for (let i = 0; i < cCount; i++) {
				const tag = r.u8();
				if (tag === 0) constants.push(undefined);
				else if (tag === 1) constants.push(null);
				else if (tag === 2) constants.push(r.u8() === 1);
				else if (tag === 3) constants.push(r.f64());
				else if (tag === 4) constants.push(r.str());
				else if (tag === 5) {
					const fi = r.u32();
					if (fi >= fnCount) return null;
					constants.push({ funcIndex: fi });
				} else return null;
			}
			const code = r.bytes();
			if (code.length > 4 * 1024 * 1024) return null;
			const icSiteCount = r.u32();
			if (icSiteCount > code.length || icSiteCount > 65536) return null;
			const smCount = r.u32();
			if (smCount > 262144) return null;
			const sourceMap: Array<[number, number, number]> = [];
			for (let i = 0; i < smCount; i++) {
				sourceMap.push([r.u32(), r.u32(), r.u32()]);
			}
			// Never execute untrusted jitSource from deserialized cachedData.
			// Discard the serialized string; Tier 2 regenerates from expectedSource.
			r.str();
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
			functions.push({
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
			});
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
	const readU16 = (): number => {
		if (pc + 2 > len) return -1;
		const v = code[pc] | (code[pc + 1] << 8);
		pc += 2;
		return v;
	};
	const readI32 = (): number => {
		if (pc + 4 > len) return -1;
		const v =
			code[pc] |
			(code[pc + 1] << 8) |
			(code[pc + 2] << 16) |
			(code[pc + 3] << 24);
		pc += 4;
		return v;
	};
	while (pc < len) {
		const op = code[pc++];
		switch (op) {
			case OP.PUSH_CONST: {
				const idx = readU16();
				if (idx < 0 || idx >= constCount) return false;
				break;
			}
			case OP.LOAD_LOCAL:
			case OP.STORE_LOCAL: {
				const idx = readU16();
				if (idx < 0 || idx >= localCount) return false;
				break;
			}
			case OP.LOAD_UPVALUE:
			case OP.STORE_UPVALUE: {
				const idx = readU16();
				if (idx < 0 || idx >= upvalueCount) return false;
				break;
			}
			case OP.LOAD_GLOBAL:
			case OP.STORE_GLOBAL: {
				const idx = readU16();
				if (idx < 0 || idx >= globalCount) return false;
				break;
			}
			case OP.GET_PROP_IC: {
				const c = readU16();
				const ic = readU16();
				if (c < 0 || c >= constCount || ic < 0 || ic >= icSiteCount)
					return false;
				break;
			}
			case OP.SET_PROP:
			case OP.MAKE_CLOSURE: {
				const c = readU16();
				if (c < 0 || c >= constCount) return false;
				break;
			}
			case OP.MAKE_ARRAY:
			case OP.MAKE_OBJECT:
			case OP.CALL:
			case OP.CONSTRUCT: {
				if (readU16() < 0) return false;
				break;
			}
			case OP.CALL_METHOD: {
				const c = readU16();
				const ic = readU16();
				const argc = readU16();
				if (
					c < 0 ||
					c >= constCount ||
					ic < 0 ||
					ic >= icSiteCount ||
					argc < 0
				) {
					return false;
				}
				break;
			}
			case OP.JUMP:
			case OP.JUMP_IF_FALSE:
			case OP.JUMP_IF_TRUE:
			case OP.JUMP_IF_NOT_NULLISH:
			case OP.LOOP_BACKEDGE:
			case OP.TRY_ENTER:
			case OP.FINALLY_ENTER: {
				const target = readI32();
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
	hotness: number;
	jitCache: WeakMap<object, JitInvoker>;
	jitSource: string;
	jitFailed: boolean;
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
		options: BytecodeEngineOptions = {},
		fromCache = false,
	) {
		if (
			!module ||
			!Array.isArray(module.functions) ||
			module.functions.length === 0
		) {
			throw new TypeError('Invalid compiled bytecode module: no functions');
		}
		this.module = module;
		this.hotThreshold = Math.max(1, options.hotThreshold ?? 20);
		this.executionMode = options.executionMode ?? 'tiered';
		this.maxInstructions = options.maxInstructions ?? 50_000_000;
		if (fromCache) this.#cachedDataHits = 1;
		this.#runtimes = module.functions.map((fn) => {
			const safeIc = Math.min(fn.icSiteCount, fn.code.length, 65536);
			return {
				fn,
				icSites: new Array<ICSite | null>(safeIc).fill(null),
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
		const budget: ExecBudget = {
			steps: 0,
			maxSteps: options?.maxInstructions ?? this.maxInstructions,
			deadlineMs:
				options?.timeoutMs !== undefined && options.timeoutMs > 0
					? Date.now() + options.timeoutMs
					: 0,
		};
		return this.#invokeRuntime(
			0,
			env,
			[],
			[],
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
					'__stomp_env__',
					src,
				) as (env: Record<string, unknown>) => unknown;
			} else {
				compiled = new Function('__stomp_env__', src) as (
					env: Record<string, unknown>,
				) => unknown;
			}
			let invoker: JitInvoker;
			if (isClosure) {
				invoker = (callEnv, thisArg, callArgs) => {
					const fn = compiled(callEnv) as (...a: unknown[]) => unknown;
					return Reflect.apply(fn, thisArg, callArgs);
				};
			} else {
				invoker = (callEnv, thisArg) =>
					Reflect.apply(compiled, thisArg, [callEnv]);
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

	#getPropWithIC(
		rt: CompiledFnRuntime,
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
		const cached = rt.icSites[icSlot];
		if (cached && cached.proto === proto && cached.prop === prop) {
			this.#icHits++;
			return target[prop];
		}
		this.#icMisses++;
		rt.icSites[icSlot] = {
			proto,
			prop,
			own: Object.prototype.hasOwnProperty.call(target, prop),
		};
		return target[prop];
	}

	#checkBudget(budget: ExecBudget, env: Record<string, unknown>): void {
		budget.steps++;
		if (budget.steps > budget.maxSteps) {
			const RealmErr = env.RangeError;
			if (typeof RealmErr === 'function') {
				throw new (RealmErr as RangeErrorConstructor)(
					'Script execution exceeded instruction budget',
				);
			}
			throw new RangeError('Script execution exceeded instruction budget');
		}
		if (budget.deadlineMs > 0 && (budget.steps & 0x3ff) === 0) {
			if (Date.now() > budget.deadlineMs) {
				const RealmErr = env.Error;
				if (typeof RealmErr === 'function') {
					throw new (RealmErr as ErrorConstructor)(
						'Script execution timed out.',
					);
				}
				throw new Error('Script execution timed out.');
			}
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

		const locals: UpvalueCell[] = new Array(fn.locals.length);
		for (let i = 0; i < fn.locals.length; i++) {
			locals[i] = { value: i < fn.params.length ? args[i] : undefined };
		}

		const code = fn.code;
		const stack: unknown[] = [];
		const tryStack: number[] = [];
		const finallyStack: FinallyFrame[] = [];
		const pendingStack: PendingCompletion[] = [];
		let pc = 0;

		const readU16 = (): number => {
			const v = code[pc] | (code[pc + 1] << 8);
			pc += 2;
			return v;
		};
		const readI32 = (): number => {
			const v =
				code[pc] |
				(code[pc + 1] << 8) |
				(code[pc + 2] << 16) |
				(code[pc + 3] << 24);
			pc += 4;
			return v;
		};

		const EnvObject =
			typeof env.Object === 'function'
				? (env.Object as ObjectConstructor)
				: null;
		const EnvArray =
			typeof env.Array === 'function' ? (env.Array as ArrayConstructor) : null;
		const closureWrapper = getRealmClosureWrapper(env);

		while (pc < code.length) {
			const op = code[pc++];
			try {
				switch (op) {
					case OP.PUSH_CONST:
						stack.push(fn.constants[readU16()]);
						break;
					case OP.PUSH_UNDEF:
						stack.push(undefined);
						break;
					case OP.PUSH_NULL:
						stack.push(null);
						break;
					case OP.PUSH_TRUE:
						stack.push(true);
						break;
					case OP.PUSH_FALSE:
						stack.push(false);
						break;
					case OP.POP:
						stack.pop();
						break;
					case OP.DUP:
						stack.push(stack[stack.length - 1]);
						break;
					case OP.LOAD_LOCAL:
						stack.push(locals[readU16()].value);
						break;
					case OP.STORE_LOCAL:
						locals[readU16()].value = stack[stack.length - 1];
						break;
					case OP.LOAD_UPVALUE:
						stack.push(upvalues[readU16()].value);
						break;
					case OP.STORE_UPVALUE:
						upvalues[readU16()].value = stack[stack.length - 1];
						break;
					case OP.LOAD_GLOBAL: {
						const name = fn.freeGlobals[readU16()];
						stack.push(env[name]);
						break;
					}
					case OP.STORE_GLOBAL: {
						const name = fn.freeGlobals[readU16()];
						env[name] = stack[stack.length - 1];
						break;
					}
					case OP.LOAD_THIS:
						stack.push(thisArg);
						break;
					case OP.GET_PROP_IC: {
						const prop = fn.constants[readU16()] as string;
						const icSlot = readU16();
						const obj = stack.pop();
						stack.push(this.#getPropWithIC(rt, icSlot, obj, prop, env));
						break;
					}
					case OP.SET_PROP: {
						const prop = fn.constants[readU16()] as string;
						const val = stack.pop();
						const obj = stack.pop() as Record<string, unknown>;
						obj[prop] = val;
						stack.push(val);
						break;
					}
					case OP.GET_ELEM: {
						const key = stack.pop() as string | number;
						const obj = stack.pop() as Record<string | number, unknown>;
						stack.push(obj[key]);
						break;
					}
					case OP.SET_ELEM: {
						const val = stack.pop();
						const key = stack.pop() as string | number;
						const obj = stack.pop() as Record<string | number, unknown>;
						obj[key] = val;
						stack.push(val);
						break;
					}
					case OP.MAKE_ARRAY: {
						const len = readU16();
						const arr: unknown[] = EnvArray
							? new EnvArray(len)
							: new Array<unknown>(len);
						for (let i = len - 1; i >= 0; i--) arr[i] = stack.pop();
						stack.push(arr);
						break;
					}
					case OP.MAKE_OBJECT: {
						const count = readU16();
						const obj: Record<string, unknown> = EnvObject
							? (new EnvObject() as Record<string, unknown>)
							: Object.create(null);
						const pairs: Array<[string, unknown]> = new Array(count);
						for (let i = count - 1; i >= 0; i--) {
							const v = stack.pop();
							const k = stack.pop() as string;
							pairs[i] = [k, v];
						}
						for (const [k, v] of pairs) obj[k] = v;
						stack.push(obj);
						break;
					}
					case OP.MAKE_CLOSURE: {
						const c = fn.constants[readU16()] as { funcIndex: number };
						const childFn = this.module.functions[c.funcIndex];
						const captured: UpvalueCell[] = childFn.upvalues.map((u) =>
							u.isLocal ? locals[u.index] : upvalues[u.index],
						);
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
						const closure = closureWrapper
							? closureWrapper(inv)
							: function (this: unknown, ...callArgs: unknown[]): unknown {
									return inv(this, callArgs);
								};
						stack.push(closure);
						break;
					}
					case OP.ADD: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a + b);
						break;
					}
					case OP.SUB: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a - b);
						break;
					}
					case OP.MUL: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a * b);
						break;
					}
					case OP.DIV: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a / b);
						break;
					}
					case OP.MOD: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a % b);
						break;
					}
					case OP.POW: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a ** b);
						break;
					}
					case OP.BIT_AND: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a & b);
						break;
					}
					case OP.BIT_OR: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a | b);
						break;
					}
					case OP.BIT_XOR: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a ^ b);
						break;
					}
					case OP.SHL: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a << b);
						break;
					}
					case OP.SHR: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a >> b);
						break;
					}
					case OP.USHR: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a >>> b);
						break;
					}
					case OP.EQ: {
						const b = stack.pop();
						const a = stack.pop();
						// eslint-disable-next-line eqeqeq -- intentional JS abstract equality
						stack.push(a == b);
						break;
					}
					case OP.NEQ: {
						const b = stack.pop();
						const a = stack.pop();
						// eslint-disable-next-line eqeqeq -- intentional JS abstract inequality
						stack.push(a != b);
						break;
					}
					case OP.STRICT_EQ: {
						const b = stack.pop();
						const a = stack.pop();
						stack.push(a === b);
						break;
					}
					case OP.STRICT_NEQ: {
						const b = stack.pop();
						const a = stack.pop();
						stack.push(a !== b);
						break;
					}
					case OP.LT: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a < b);
						break;
					}
					case OP.LTE: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a <= b);
						break;
					}
					case OP.GT: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a > b);
						break;
					}
					case OP.GTE: {
						const b = stack.pop() as number;
						const a = stack.pop() as number;
						stack.push(a >= b);
						break;
					}
					case OP.IN: {
						const b = stack.pop() as object;
						const a = stack.pop() as PropertyKey;
						stack.push(a in b);
						break;
					}
					case OP.INSTANCEOF: {
						const b = stack.pop() as new (...a: unknown[]) => unknown;
						const a = stack.pop();
						stack.push(a instanceof b);
						break;
					}
					case OP.NEG:
						stack.push(-(stack.pop() as number));
						break;
					case OP.POS:
						stack.push(+(stack.pop() as number));
						break;
					case OP.NOT:
						stack.push(!stack.pop());
						break;
					case OP.BIT_NOT:
						stack.push(~(stack.pop() as number));
						break;
					case OP.TYPEOF:
						stack.push(typeof stack.pop());
						break;
					case OP.JUMP:
						pc = readI32();
						break;
					case OP.JUMP_IF_FALSE: {
						const target = readI32();
						if (!stack.pop()) pc = target;
						break;
					}
					case OP.JUMP_IF_TRUE: {
						const target = readI32();
						if (stack.pop()) pc = target;
						break;
					}
					case OP.JUMP_IF_NOT_NULLISH: {
						const target = readI32();
						const v = stack.pop();
						if (v !== null && v !== undefined) pc = target;
						break;
					}
					case OP.LOOP_BACKEDGE: {
						const target = readI32();
						this.#checkBudget(budget, env);
						rt.hotness++;
						if (
							upvalues.length === 0 &&
							budget.deadlineMs === 0 &&
							rt.hotness === this.hotThreshold
						) {
							this.#tryPromoteJit(fnIndex, rt, fnIndex !== 0, env, compileJit);
						}
						pc = target;
						break;
					}
					case OP.CALL: {
						this.#checkBudget(budget, env);
						const argc = readU16();
						if (argc === 0) {
							const callee = stack.pop() as () => unknown;
							if (typeof callee !== 'function') {
								throw this.#makeTypeError(env, 'Callee is not a function');
							}
							stack.push(callee.call(undefined));
						} else if (argc === 1) {
							const a0 = stack.pop();
							const callee = stack.pop() as (x: unknown) => unknown;
							if (typeof callee !== 'function') {
								throw this.#makeTypeError(env, 'Callee is not a function');
							}
							stack.push(callee.call(undefined, a0));
						} else if (argc === 2) {
							const a1 = stack.pop();
							const a0 = stack.pop();
							const callee = stack.pop() as (x: unknown, y: unknown) => unknown;
							if (typeof callee !== 'function') {
								throw this.#makeTypeError(env, 'Callee is not a function');
							}
							stack.push(callee.call(undefined, a0, a1));
						} else {
							const callArgs = new Array<unknown>(argc);
							for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack.pop();
							const callee = stack.pop() as (...a: unknown[]) => unknown;
							if (typeof callee !== 'function') {
								throw this.#makeTypeError(env, 'Callee is not a function');
							}
							stack.push(Reflect.apply(callee, undefined, callArgs));
						}
						break;
					}
					case OP.CALL_METHOD: {
						this.#checkBudget(budget, env);
						const prop = fn.constants[readU16()] as string;
						const icSlot = readU16();
						const argc = readU16();
						if (argc === 0) {
							const obj = stack.pop();
							const method = this.#getPropWithIC(rt, icSlot, obj, prop, env);
							if (typeof method !== 'function') {
								throw this.#makeTypeError(env, `${prop} is not a function`);
							}
							stack.push((method as () => unknown).call(obj));
						} else if (argc === 1) {
							const a0 = stack.pop();
							const obj = stack.pop();
							const method = this.#getPropWithIC(rt, icSlot, obj, prop, env);
							if (typeof method !== 'function') {
								throw this.#makeTypeError(env, `${prop} is not a function`);
							}
							stack.push((method as (x: unknown) => unknown).call(obj, a0));
						} else {
							const callArgs = new Array<unknown>(argc);
							for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack.pop();
							const obj = stack.pop();
							const method = this.#getPropWithIC(rt, icSlot, obj, prop, env);
							if (typeof method !== 'function') {
								throw this.#makeTypeError(env, `${prop} is not a function`);
							}
							stack.push(Reflect.apply(method, obj, callArgs));
						}
						break;
					}
					case OP.CONSTRUCT: {
						this.#checkBudget(budget, env);
						const argc = readU16();
						const callArgs = new Array<unknown>(argc);
						for (let i = argc - 1; i >= 0; i--) callArgs[i] = stack.pop();
						const ctor = stack.pop() as new (...a: unknown[]) => unknown;
						stack.push(Reflect.construct(ctor, callArgs));
						break;
					}
					case OP.RETURN: {
						const retVal = stack.pop();
						if (finallyStack.length > 0) {
							const ff = finallyStack.pop()!;
							while (tryStack.length > ff.tryDepth) tryStack.pop();
							pendingStack.push({ kind: 'return', value: retVal });
							pc = ff.pc;
							break;
						}
						return retVal;
					}
					case OP.THROW:
						throw stack.pop();
					case OP.TRY_ENTER:
						tryStack.push(readI32());
						break;
					case OP.TRY_EXIT:
						tryStack.pop();
						break;
					case OP.FINALLY_ENTER:
						finallyStack.push({ pc: readI32(), tryDepth: tryStack.length });
						break;
					case OP.FINALLY_EXIT:
						finallyStack.pop();
						pendingStack.push({ kind: 'normal' });
						break;
					case OP.FINALLY_END: {
						const pending = pendingStack.pop();
						if (pending) {
							if (pending.kind === 'return') {
								if (finallyStack.length > 0) {
									const ff = finallyStack.pop()!;
									while (tryStack.length > ff.tryDepth) tryStack.pop();
									pendingStack.push(pending);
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
						return stack.pop();
					default:
						throw new Error(`Unknown ESTG opcode 0x${op.toString(16)}`);
				}
			} catch (err) {
				const topFinally =
					finallyStack.length > 0
						? finallyStack[finallyStack.length - 1]
						: null;
				if (
					tryStack.length > 0 &&
					(!topFinally || tryStack.length > topFinally.tryDepth)
				) {
					pc = tryStack.pop()!;
					stack.push(err);
				} else if (topFinally) {
					finallyStack.pop();
					pendingStack.push({ kind: 'throw', value: err });
					pc = topFinally.pc;
				} else {
					throw err;
				}
			}
		}

		return stack.pop();
	}
}
