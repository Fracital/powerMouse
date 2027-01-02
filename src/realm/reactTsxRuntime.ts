// Pure TypeScript React/JSX/TSX transformer, React Fast Refresh HMR runtime,
// StompRealm/StompVM rewriter adapter, and lightweight React 19 + VirtualDOM
// execution runtime.
//
// Zero external dependencies, zero import-time side effects, tree-shakeable,
// and works identically in Node, browsers, Workers, and strict-CSP environments.

import type {
	HmrEngine,
	HmrLoadOptions,
	HmrUpdateResult,
} from '../kernel/HmrEngine';
import type {
	StompRewriter,
	StompRewriterContext,
	StompRewriterOutput,
} from './StompRealm';

const EVENT_NAME_CACHE = new Map<string, string>();
const EVENT_NAME_CACHE_LIMIT = 256;

function isEnumNumericLiteral(value: string): boolean {
	const len = value.length;
	if (len === 0) return false;
	let i = value.charCodeAt(0) === 45 ? 1 : 0;
	if (i >= len) return false;
	if (
		value.charCodeAt(i) === 48 &&
		i + 1 < len &&
		(value.charCodeAt(i + 1) | 32) === 120
	) {
		i += 2;
		if (i >= len) return false;
		for (; i < len; i++) {
			const c = value.charCodeAt(i);
			if (!(
				(c >= 48 && c <= 57) ||
				(c >= 65 && c <= 70) ||
				(c >= 97 && c <= 102)
			)) {
				return false;
			}
		}
		return true;
	}
	const startDigits = i;
	while (i < len) {
		const c = value.charCodeAt(i);
		if (c >= 48 && c <= 57) i++;
		else break;
	}
	if (i === startDigits) return false;
	if (i === len) return true;
	if (value.charCodeAt(i) !== 46) return false;
	i++;
	if (i >= len) return false;
	for (; i < len; i++) {
		const c = value.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

// ---- Public Types ------------------------------------------------------------

export type JsxRuntimeMode = 'automatic' | 'automatic-dev' | 'classic';
export type ReactDirective = 'use client' | 'use server';

export interface TransformReactTsxOptions {
	/** Source filename used in jsxDEV source metadata and Fast Refresh IDs. */
	filename?: string;
	/** JSX transform mode. Defaults to `'automatic'`. */
	runtime?: JsxRuntimeMode;
	/** Import source for automatic runtime. Defaults to `'react'`. */
	importSource?: string;
	/** Classic JSX factory expression. Defaults to `'React.createElement'`. */
	pragma?: string;
	/** Classic JSX fragment expression. Defaults to `'React.Fragment'`. */
	pragmaFrag?: string;
	/** Emit import statements for automatic runtime helpers. Defaults to `true`. */
	injectImports?: boolean;
	/** Helper identifier for single/zero-child automatic JSX. Defaults to `'_jsx'`. */
	jsxHelperName?: string;
	/** Helper identifier for multi-child automatic JSX. Defaults to `'_jsxs'`. */
	jsxsHelperName?: string;
	/** Helper identifier for development automatic JSX. Defaults to `'_jsxDEV'`. */
	jsxDevHelperName?: string;
	/** Helper identifier for automatic Fragment. Defaults to `'_Fragment'`. */
	fragmentHelperName?: string;
	/** Shorthand to enable `'automatic-dev'` when runtime is `'automatic'`. */
	development?: boolean;
	/** Instrument PascalCase components with `$RefreshReg$` and `$RefreshSig$`. */
	fastRefresh?: boolean;
	/** Strip TypeScript type syntax and lower enums. Defaults to `true`. */
	stripTypes?: boolean;
	/** Enable JSX element/fragment parsing. Defaults to `true`. */
	isTsx?: boolean;
}

export interface TransformReactTsxResult {
	readonly code: string;
	readonly runtime: JsxRuntimeMode;
	readonly pragma: string;
	readonly pragmaFrag: string;
	readonly importSource: string;
	readonly directives: readonly ReactDirective[];
	readonly isClientModule: boolean;
	readonly isServerModule: boolean;
	readonly usedJsx: boolean;
	readonly usedJsxs: boolean;
	readonly usedJsxDev: boolean;
	readonly usedFragment: boolean;
	readonly registeredComponents: readonly string[];
	readonly hookSignatures: Readonly<Record<string, string>>;
}

export interface ReactRewriterOptions extends TransformReactTsxOptions {
	/** Optional downstream StompRewriter applied after TSX transformation. */
	chainRewriter?: StompRewriter;
	/** Only transform files matching JSX/TS extensions or syntax when false. Defaults to `true`. */
	alwaysTransform?: boolean;
}

// ---- HTML Entities for JSX Text ----------------------------------------------

const JSX_NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: '\u00a0',
	copy: '\u00a9',
	reg: '\u00ae',
	trade: '\u2122',
};
Object.setPrototypeOf(JSX_NAMED_ENTITIES, null);

function decodeJsxEntities(raw: string): string {
	let amp = raw.indexOf('&');
	if (amp === -1) return raw;
	let out = '';
	let last = 0;
	while (amp !== -1) {
		const semi = raw.indexOf(';', amp + 1);
		if (semi === -1) break;
		const eLen = semi - amp - 1;
		let repl: string | undefined;
		if (eLen > 0) {
			if (raw.charCodeAt(amp + 1) === 35) {
				const c1 = eLen > 1 ? raw.charCodeAt(amp + 2) : 0;
				let code = 0;
				let i = amp + 2;
				let valid = true;
				if (c1 === 120 || c1 === 88) {
					i++;
					if (i >= semi) valid = false;
					for (; i < semi; i++) {
						const c = raw.charCodeAt(i);
						let d: number;
						if (c >= 48 && c <= 57) d = c - 48;
						else if ((c | 32) >= 97 && (c | 32) <= 102) d = (c | 32) - 87;
						else {
							valid = false;
							break;
						}
						code = code * 16 + d;
						if (code > 0x10ffff) {
							valid = false;
							break;
						}
					}
				} else {
					if (i >= semi) valid = false;
					for (; i < semi; i++) {
						const c = raw.charCodeAt(i);
						if (c < 48 || c > 57) {
							valid = false;
							break;
						}
						code = code * 10 + (c - 48);
						if (code > 0x10ffff) {
							valid = false;
							break;
						}
					}
				}
				if (valid && code >= 0 && code <= 0x10ffff) {
					repl = String.fromCodePoint(code);
				}
			} else if (eLen <= 5) {
				const entity = raw.slice(amp + 1, semi);
				repl = JSX_NAMED_ENTITIES[entity];
			}
		}
		if (repl !== undefined) {
			out += raw.slice(last, amp) + repl;
			last = semi + 1;
			amp = raw.indexOf('&', last);
		} else {
			amp = raw.indexOf('&', amp + 1);
		}
	}
	return last === 0 ? raw : out + raw.slice(last);
}

// ---- Character & Identifier Helpers ------------------------------------------

function isIdentStart(ch: number): boolean {
	return (
		(ch >= 65 && ch <= 90) ||
		(ch >= 97 && ch <= 122) ||
		ch === 95 ||
		ch === 36 ||
		ch >= 128
	);
}

function isIdentPart(ch: number): boolean {
	return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isJsxNamePart(ch: number): boolean {
	return isIdentPart(ch) || ch === 45; // '-'
}

function isWhitespace(ch: number): boolean {
	return (
		ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11
	);
}

function isValidJsIdentifier(name: string): boolean {
	if (name.length === 0) return false;
	if (!isIdentStart(name.charCodeAt(0))) return false;
	for (let i = 1; i < name.length; i++) {
		if (!isIdentPart(name.charCodeAt(i))) return false;
	}
	return true;
}

function isExprPrefixKeyword(word: string): boolean {
	switch (word) {
		case 'return':
		case 'throw':
		case 'case':
		case 'yield':
		case 'await':
		case 'async':
		case 'typeof':
		case 'void':
		case 'delete':
		case 'in':
		case 'instanceof':
		case 'of':
		case 'new':
		case 'else':
		case 'do':
		case 'export':
		case 'default':
			return true;
		default:
			return false;
	}
}

function isBuiltinHook(hookName: string): boolean {
	switch (hookName.length) {
		case 3:
			return hookName === 'use';
		case 5:
			return hookName === 'useId';
		case 6:
			return hookName === 'useRef';
		case 7:
			return hookName === 'useMemo';
		case 8:
			return hookName === 'useState';
		case 9:
			return hookName === 'useEffect';
		case 10:
			return hookName === 'useReducer' || hookName === 'useContext';
		case 11:
			return hookName === 'useCallback';
		case 13:
			return (
				hookName === 'useTransition' ||
				hookName === 'useOptimistic' ||
				hookName === 'useFormStatus' ||
				hookName === 'useDebugValue'
			);
		case 14:
			return hookName === 'useActionState';
		case 15:
			return hookName === 'useLayoutEffect';
		case 16:
			return hookName === 'useDeferredValue';
		case 18:
			return hookName === 'useInsertionEffect';
		case 19:
			return hookName === 'useImperativeHandle';
		case 20:
			return hookName === 'useSyncExternalStore';
		default:
			return false;
	}
}

// ---- Pragma & Directive Scanner ----------------------------------------------

interface PragmaScanResult {
	runtime?: JsxRuntimeMode;
	importSource?: string;
	pragma?: string;
	pragmaFrag?: string;
}

const EMPTY_PRAGMAS: PragmaScanResult = Object.freeze({});

function scanPragmas(source: string): PragmaScanResult {
	// Only inspect leading comments and pragma annotations near the top of the file.
	const jsxAt = source.indexOf('@jsx');
	if (jsxAt === -1 || jsxAt >= 4096) {
		return EMPTY_PRAGMAS;
	}
	const result: PragmaScanResult = {};
	const commentRe = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
	let match: RegExpExecArray | null;
	const head = source.length > 4096 ? source.slice(0, 4096) : source;
	while ((match = commentRe.exec(head)) !== null) {
		const text = match[0];
		const runtimeMatch = /@jsxRuntime\s+(classic|automatic)\b/.exec(text);
		if (runtimeMatch) {
			result.runtime = runtimeMatch[1] as JsxRuntimeMode;
		}
		const sourceMatch = /@jsxImportSource\s+([^\s*]+)/.exec(text);
		if (sourceMatch) {
			result.importSource = sourceMatch[1];
		}
		const pragmaMatch = /@jsx\s+([A-Za-z_$][A-Za-z0-9_$.]*)/.exec(text);
		if (pragmaMatch) {
			result.pragma = pragmaMatch[1];
			if (!result.runtime) {
				result.runtime = 'classic';
			}
		}
		const fragMatch = /@jsxFrag\s+([A-Za-z_$][A-Za-z0-9_$.]*)/.exec(text);
		if (fragMatch) {
			result.pragmaFrag = fragMatch[1];
		}
	}
	return result;
}

interface DirectiveScanResult {
	directives: ReactDirective[];
	prologueEnd: number;
	prologueText: string;
}

function scanLeadingDirectives(source: string): DirectiveScanResult {
	const directives: ReactDirective[] = [];
	let i = 0;
	const n = source.length;
	let prologueEnd = 0;

	while (i < n) {
		// Skip whitespace and comments.
		while (i < n) {
			const ch = source.charCodeAt(i);
			if (isWhitespace(ch)) {
				i++;
				continue;
			}
			if (ch === 47 && source.charCodeAt(i + 1) === 47) {
				i += 2;
				while (i < n && source.charCodeAt(i) !== 10) i++;
				continue;
			}
			if (ch === 47 && source.charCodeAt(i + 1) === 42) {
				i += 2;
				while (
					i < n &&
					!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
				) {
					i++;
				}
				i += 2;
				continue;
			}
			break;
		}
		if (i >= n) break;
		const quote = source.charCodeAt(i);
		if (quote !== 39 && quote !== 34) break;
		let j = i + 1;
		while (j < n && source.charCodeAt(j) !== quote) {
			if (source.charCodeAt(j) === 92) j++;
			j++;
		}
		if (j >= n) break;
		const literal = source.slice(i + 1, j);
		j++;
		// Optional trailing spaces and semicolon.
		while (j < n && (source.charCodeAt(j) === 32 || source.charCodeAt(j) === 9))
			j++;
		let hadSemicolon = false;
		if (j < n && source.charCodeAt(j) === 59) {
			hadSemicolon = true;
			j++;
		}
		// Without a semicolon, must be followed by newline, comment, or EOF (ASI).
		if (
			!hadSemicolon &&
			j < n &&
			source.charCodeAt(j) !== 10 &&
			source.charCodeAt(j) !== 13 &&
			source.charCodeAt(j) !== 47
		) {
			break;
		}
		if (literal === 'use client' || literal === 'use server') {
			directives.push(literal);
		}
		if (
			literal === 'use client' ||
			literal === 'use server' ||
			literal === 'use strict'
		) {
			if (j < n && source.charCodeAt(j) === 13) j++;
			if (j < n && source.charCodeAt(j) === 10) j++;
			prologueEnd = j;
			i = j;
			continue;
		}
		break;
	}

	return {
		directives,
		prologueEnd,
		prologueText: source.slice(0, prologueEnd),
	};
}

// ---- Recursive-Descent TSX/JSX + TypeScript Transformer ----------------------

interface ComponentSignatureInfo {
	name: string;
	signature: string;
	customHooks: string[];
}

class TsxTransformer {
	readonly src: string;
	readonly len: number;
	readonly filename: string;
	readonly runtime: JsxRuntimeMode;
	readonly pragma: string;
	readonly pragmaFrag: string;
	readonly jsxHelper: string;
	readonly jsxsHelper: string;
	readonly jsxDevHelper: string;
	readonly fragmentHelper: string;
	readonly stripTypes: boolean;
	readonly isTsx: boolean;

	pos = 0;
	usedJsx = false;
	usedJsxs = false;
	usedJsxDev = false;
	usedFragment = false;

	private exprAllowed = true;
	private parenStack: Array<'ctrl' | 'expr'> = [];
	private lastKeyword = '';

	constructor(
		src: string,
		opts: {
			filename: string;
			runtime: JsxRuntimeMode;
			pragma: string;
			pragmaFrag: string;
			jsxHelper: string;
			jsxsHelper: string;
			jsxDevHelper: string;
			fragmentHelper: string;
			stripTypes: boolean;
			isTsx: boolean;
		},
	) {
		this.src = src;
		this.len = src.length;
		this.filename = opts.filename;
		this.runtime = opts.runtime;
		this.pragma = opts.pragma;
		this.pragmaFrag = opts.pragmaFrag;
		this.jsxHelper = opts.jsxHelper;
		this.jsxsHelper = opts.jsxsHelper;
		this.jsxDevHelper = opts.jsxDevHelper;
		this.fragmentHelper = opts.fragmentHelper;
		this.stripTypes = opts.stripTypes;
		this.isTsx = opts.isTsx;
	}

	transform(): string {
		return this.transformRange(this.len, null);
	}

	private getLineCol(offset: number): { line: number; col: number } {
		let line = 1;
		let col = 1;
		for (let i = 0; i < offset && i < this.len; i++) {
			if (this.src.charCodeAt(i) === 10) {
				line++;
				col = 1;
			} else {
				col++;
			}
		}
		return { line, col };
	}

	private skipWsAndCommentsAt(p: number): number {
		const s = this.src;
		const n = this.len;
		while (p < n) {
			const ch = s.charCodeAt(p);
			if (isWhitespace(ch)) {
				p++;
				continue;
			}
			if (ch === 47 && s.charCodeAt(p + 1) === 47) {
				p += 2;
				while (p < n && s.charCodeAt(p) !== 10) p++;
				continue;
			}
			if (ch === 47 && s.charCodeAt(p + 1) === 42) {
				p += 2;
				while (
					p < n &&
					!(s.charCodeAt(p) === 42 && s.charCodeAt(p + 1) === 47)
				) {
					p++;
				}
				p = Math.min(n, p + 2);
				continue;
			}
			break;
		}
		return p;
	}

	private skipSpacesSameLineAt(p: number): number {
		const s = this.src;
		const n = this.len;
		while (p < n) {
			const ch = s.charCodeAt(p);
			if (ch === 32 || ch === 9) {
				p++;
				continue;
			}
			if (ch === 47 && s.charCodeAt(p + 1) === 42) {
				const end = s.indexOf('*/', p + 2);
				if (end !== -1 && !s.slice(p, end).includes('\n')) {
					p = end + 2;
					continue;
				}
			}
			break;
		}
		return p;
	}

	private readIdentAt(p: number): { name: string; end: number } | null {
		if (p >= this.len || !isIdentStart(this.src.charCodeAt(p))) return null;
		let end = p + 1;
		while (end < this.len && isIdentPart(this.src.charCodeAt(end))) end++;
		return { name: this.src.slice(p, end), end };
	}

	private skipStringAt(p: number): number {
		const quote = this.src.charCodeAt(p);
		p++;
		while (p < this.len) {
			const ch = this.src.charCodeAt(p);
			if (ch === 92) {
				p += 2;
				continue;
			}
			if (ch === quote) return p + 1;
			p++;
		}
		return this.len;
	}

	private skipRegexAt(p: number): number {
		p++; // leading '/'
		let inClass = false;
		while (p < this.len) {
			const ch = this.src.charCodeAt(p);
			if (ch === 92) {
				p += 2;
				continue;
			}
			if (ch === 91) {
				inClass = true;
			} else if (ch === 93) {
				inClass = false;
			} else if (ch === 47 && !inClass) {
				p++;
				while (p < this.len && isIdentPart(this.src.charCodeAt(p))) p++;
				return p;
			} else if (ch === 10 || ch === 13) {
				return p;
			}
			p++;
		}
		return this.len;
	}

	private skipBalancedAt(p: number, openCh: number, closeCh: number): number {
		if (this.src.charCodeAt(p) !== openCh) return p;
		let depth = 1;
		p++;
		while (p < this.len && depth > 0) {
			const ch = this.src.charCodeAt(p);
			if (ch === 39 || ch === 34) {
				p = this.skipStringAt(p);
				continue;
			}
			if (ch === 96) {
				p = this.skipTemplateRawAt(p);
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(p + 1) === 47) {
				p += 2;
				while (p < this.len && this.src.charCodeAt(p) !== 10) p++;
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(p + 1) === 42) {
				p += 2;
				while (
					p < this.len &&
					!(this.src.charCodeAt(p) === 42 && this.src.charCodeAt(p + 1) === 47)
				) {
					p++;
				}
				p = Math.min(this.len, p + 2);
				continue;
			}
			if (ch === openCh) depth++;
			else if (ch === closeCh) depth--;
			p++;
		}
		return p;
	}

	private skipTemplateRawAt(p: number): number {
		p++; // '`'
		while (p < this.len) {
			const ch = this.src.charCodeAt(p);
			if (ch === 92) {
				p += 2;
				continue;
			}
			if (ch === 96) return p + 1;
			if (ch === 36 && this.src.charCodeAt(p + 1) === 123) {
				p = this.skipBalancedAt(p + 1, 123, 125);
				continue;
			}
			p++;
		}
		return this.len;
	}

	/**
	 * Skips a TypeScript angle-bracket generic list `<...>` starting at `p`.
	 * Returns the index after the closing `>`, or -1 if invalid.
	 */
	private trySkipAngleBracketsAt(p: number, strictTypeChars: boolean): number {
		if (this.src.charCodeAt(p) !== 60) return -1;
		let depth = 1;
		let parenDepth = 0;
		let braceDepth = 0;
		let bracketDepth = 0;
		p++;
		while (p < this.len && depth > 0) {
			const ch = this.src.charCodeAt(p);
			if (ch === 39 || ch === 34) {
				p = this.skipStringAt(p);
				continue;
			}
			if (ch === 96) {
				p = this.skipTemplateRawAt(p);
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(p + 1) === 47) {
				p += 2;
				while (p < this.len && this.src.charCodeAt(p) !== 10) p++;
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(p + 1) === 42) {
				p += 2;
				while (
					p < this.len &&
					!(this.src.charCodeAt(p) === 42 && this.src.charCodeAt(p + 1) === 47)
				) {
					p++;
				}
				p = Math.min(this.len, p + 2);
				continue;
			}
			if (ch === 40) parenDepth++;
			else if (ch === 41) {
				if (parenDepth === 0) return -1;
				parenDepth--;
			} else if (ch === 123) braceDepth++;
			else if (ch === 125) {
				if (braceDepth === 0) return -1;
				braceDepth--;
			} else if (ch === 91) bracketDepth++;
			else if (ch === 93) {
				if (bracketDepth === 0) return -1;
				bracketDepth--;
			} else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
				if (ch === 61 && this.src.charCodeAt(p + 1) === 62) {
					// '=>' inside function type parameter list is valid, skip both chars.
					p += 2;
					continue;
				}
				if (strictTypeChars) {
					// Disallow statement separators and logical ops at top level of type args.
					if (ch === 59) return -1; // ';'
					if (ch === 38 && this.src.charCodeAt(p + 1) === 38) return -1; // '&&'
					if (ch === 124 && this.src.charCodeAt(p + 1) === 124) return -1; // '||'
				}
				if (ch === 60) depth++;
				else if (ch === 62) {
					depth--;
					if (depth === 0) return p + 1;
				}
			}
			p++;
		}
		return -1;
	}

	/**
	 * Skips a TypeScript type expression starting at `p` until one of `stopChars`
	 * is encountered at nesting depth 0.
	 */
	private skipTypeExprAt(
		p: number,
		stopChars: string,
		stopOnAssign: boolean,
		stopOnArrow: boolean,
		stopOnNewlineAsi: boolean,
	): number {
		let parenDepth = 0;
		let braceDepth = 0;
		let bracketDepth = 0;
		let angleDepth = 0;
		let conditionalDepth = 0;

		p = this.skipWsAndCommentsAt(p);
		let hadTypeToken = false;

		while (p < this.len) {
			const ch = this.src.charCodeAt(p);

			if (isWhitespace(ch)) {
				if (
					stopOnNewlineAsi &&
					(ch === 10 || ch === 13) &&
					parenDepth === 0 &&
					braceDepth === 0 &&
					bracketDepth === 0 &&
					angleDepth === 0 &&
					hadTypeToken
				) {
					const next = this.skipWsAndCommentsAt(p);
					if (next >= this.len) return p;
					const nch = this.src.charCodeAt(next);
					// Continue across newlines for union/intersection/conditional/extends/member.
					if (
						nch === 124 || // '|'
						nch === 38 || // '&'
						nch === 63 || // '?'
						nch === 58 || // ':'
						nch === 46 || // '.'
						nch === 91 // '['
					) {
						p = next;
						continue;
					}
					const id = this.readIdentAt(next);
					if (id && (id.name === 'extends' || id.name === 'is')) {
						p = next;
						continue;
					}
					return p;
				}
				p++;
				continue;
			}

			if (ch === 47 && this.src.charCodeAt(p + 1) === 47) {
				p += 2;
				while (p < this.len && this.src.charCodeAt(p) !== 10) p++;
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(p + 1) === 42) {
				p += 2;
				while (
					p < this.len &&
					!(this.src.charCodeAt(p) === 42 && this.src.charCodeAt(p + 1) === 47)
				) {
					p++;
				}
				p = Math.min(this.len, p + 2);
				continue;
			}

			if (ch === 39 || ch === 34) {
				p = this.skipStringAt(p);
				hadTypeToken = true;
				continue;
			}
			if (ch === 96) {
				p = this.skipTemplateRawAt(p);
				hadTypeToken = true;
				continue;
			}

			if (
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0 &&
				angleDepth === 0
			) {
				if (ch === 61 && this.src.charCodeAt(p + 1) === 62) {
					if (stopOnArrow) return p;
					// Function type arrow '=>' inside type expression.
					p += 2;
					hadTypeToken = false;
					continue;
				}
				if (
					stopOnAssign &&
					ch === 61 &&
					this.src.charCodeAt(p + 1) !== 62 &&
					this.src.charCodeAt(p + 1) !== 61
				) {
					return p;
				}
				if (ch === 58 && conditionalDepth > 0) {
					conditionalDepth--;
					p++;
					hadTypeToken = false;
					continue;
				}
				if (ch === 63) {
					// Conditional type '?' if followed by something that looks like conditional.
					conditionalDepth++;
					p++;
					hadTypeToken = false;
					continue;
				}
				if (stopChars.includes(this.src[p])) {
					return p;
				}
				// Stop on binary/logical operators that cannot appear in TS types.
				if (
					(ch === 38 && this.src.charCodeAt(p + 1) === 38) || // &&
					(ch === 124 && this.src.charCodeAt(p + 1) === 124) || // ||
					(ch === 63 && this.src.charCodeAt(p + 1) === 63) || // ??
					ch === 43 || // +
					(ch === 45 && hadTypeToken) || // - (unless negative literal type)
					ch === 42 || // *
					ch === 47 || // /
					ch === 37 || // %
					ch === 33 || // !
					(ch === 61 && this.src.charCodeAt(p + 1) === 61) // ==
				) {
					return p;
				}
			}

			if (ch === 40) {
				parenDepth++;
				p++;
				continue;
			}
			if (ch === 41) {
				if (parenDepth === 0) return p;
				parenDepth--;
				hadTypeToken = true;
				p++;
				continue;
			}
			if (ch === 123) {
				braceDepth++;
				p++;
				continue;
			}
			if (ch === 125) {
				if (braceDepth === 0) return p;
				braceDepth--;
				hadTypeToken = true;
				p++;
				continue;
			}
			if (ch === 91) {
				bracketDepth++;
				p++;
				continue;
			}
			if (ch === 93) {
				if (bracketDepth === 0) return p;
				bracketDepth--;
				hadTypeToken = true;
				p++;
				continue;
			}
			if (
				ch === 60 &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0
			) {
				angleDepth++;
				p++;
				continue;
			}
			if (
				ch === 62 &&
				parenDepth === 0 &&
				braceDepth === 0 &&
				bracketDepth === 0
			) {
				if (angleDepth === 0) return p;
				angleDepth--;
				hadTypeToken = true;
				p++;
				continue;
			}

			if (isIdentStart(ch)) {
				const id = this.readIdentAt(p)!;
				if (
					parenDepth === 0 &&
					braceDepth === 0 &&
					bracketDepth === 0 &&
					angleDepth === 0 &&
					hadTypeToken &&
					id.name !== 'extends' &&
					id.name !== 'is' &&
					id.name !== 'in' &&
					id.name !== 'keyof' &&
					id.name !== 'typeof' &&
					id.name !== 'readonly' &&
					id.name !== 'infer' &&
					id.name !== 'unique' &&
					id.name !== 'asserts'
				) {
					// If we encounter an unexpected keyword like 'as', 'satisfies', 'of', 'instanceof', stop.
					if (
						id.name === 'as' ||
						id.name === 'satisfies' ||
						id.name === 'of' ||
						id.name === 'instanceof'
					) {
						return p;
					}
				}
				if (
					id.name === 'extends' ||
					id.name === 'is' ||
					id.name === 'keyof' ||
					id.name === 'typeof' ||
					id.name === 'readonly' ||
					id.name === 'infer' ||
					id.name === 'asserts'
				) {
					hadTypeToken = false;
				} else {
					hadTypeToken = true;
				}
				p = id.end;
				continue;
			}

			if (ch === 124 || ch === 38 || ch === 46) {
				hadTypeToken = false;
				p++;
				continue;
			}

			hadTypeToken = true;
			p++;
		}
		return p;
	}

	/**
	 * Disambiguates TypeScript generic arrow functions `<T,>(x: T) => x`
	 * from JSX elements `<Tag />` and JSX fragments `<>...</>`.
	 */
	private matchGenericArrowAt(p: number): { afterAngle: number } | null {
		if (!this.stripTypes || this.src.charCodeAt(p) !== 60) return null;
		const afterOpen = this.skipWsAndCommentsAt(p + 1);
		if (afterOpen < this.len && this.src.charCodeAt(afterOpen) === 62) {
			// `<>` is always a JSX Fragment.
			return null;
		}
		const afterAngle = this.trySkipAngleBracketsAt(p, true);
		if (afterAngle === -1) return null;

		const afterWs = this.skipWsAndCommentsAt(afterAngle);
		if (afterWs >= this.len || this.src.charCodeAt(afterWs) !== 40) {
			return null;
		}
		const afterParen = this.skipBalancedAt(afterWs, 40, 41);
		let probe = this.skipWsAndCommentsAt(afterParen);
		if (probe < this.len && this.src.charCodeAt(probe) === 58) {
			// Optional return type annotation before '=>'
			probe = this.skipTypeExprAt(probe + 1, '{};', false, true, false);
			probe = this.skipWsAndCommentsAt(probe);
		}
		if (
			probe + 1 < this.len &&
			this.src.charCodeAt(probe) === 61 &&
			this.src.charCodeAt(probe + 1) === 62
		) {
			return { afterAngle };
		}
		return null;
	}

	/**
	 * Checks whether `(` at `p` starts an arrow function parameter list.
	 */
	private isArrowParenAt(p: number): boolean {
		if (this.src.charCodeAt(p) !== 40) return false;
		const afterParen = this.skipBalancedAt(p, 40, 41);
		let probe = this.skipWsAndCommentsAt(afterParen);
		if (
			probe + 1 < this.len &&
			this.src.charCodeAt(probe) === 61 &&
			this.src.charCodeAt(probe + 1) === 62
		) {
			return true;
		}
		if (
			this.stripTypes &&
			probe < this.len &&
			this.src.charCodeAt(probe) === 58
		) {
			probe = this.skipTypeExprAt(probe + 1, '{};', false, true, false);
			probe = this.skipWsAndCommentsAt(probe);
			if (
				probe + 1 < this.len &&
				this.src.charCodeAt(probe) === 61 &&
				this.src.charCodeAt(probe + 1) === 62
			) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Transforms a function/arrow/method parameter list `(...)`, stripping
	 * TypeScript parameter types, optional `?`, `this: Type`, and modifiers.
	 */
	private transformParamList(
		collectConstructorProps?: Array<{ name: string }>,
	): string {
		// Expects this.pos at '('.
		const endParen = this.skipBalancedAt(this.pos, 40, 41);
		this.pos++; // skip '('
		const params: string[] = [];

		while (this.pos < endParen - 1) {
			this.pos = this.skipWsAndCommentsAt(this.pos);
			if (this.pos >= endParen - 1) break;

			let isCtorProp = false;
			// Strip constructor parameter accessibility / readonly modifiers.
			while (this.stripTypes && this.pos < endParen - 1) {
				const id = this.readIdentAt(this.pos);
				if (
					id &&
					(id.name === 'public' ||
						id.name === 'private' ||
						id.name === 'protected' ||
						id.name === 'readonly' ||
						id.name === 'override')
				) {
					const next = this.skipWsAndCommentsAt(id.end);
					if (
						next < endParen - 1 &&
						this.src.charCodeAt(next) !== 44 &&
						this.src.charCodeAt(next) !== 58 &&
						this.src.charCodeAt(next) !== 61 &&
						this.src.charCodeAt(next) !== 41
					) {
						isCtorProp = true;
						this.pos = next;
						continue;
					}
				}
				break;
			}

			// Handle `this: SomeType` fake first parameter in TypeScript.
			if (this.stripTypes) {
				const id = this.readIdentAt(this.pos);
				if (id && id.name === 'this') {
					const next = this.skipWsAndCommentsAt(id.end);
					if (next < endParen - 1 && this.src.charCodeAt(next) === 58) {
						let skip = this.skipTypeExprAt(next + 1, ',)', true, false, false);
						skip = this.skipWsAndCommentsAt(skip);
						if (skip < endParen - 1 && this.src.charCodeAt(skip) === 44) skip++;
						this.pos = skip;
						continue;
					}
				}
			}

			let paramOut = '';
			let paramName = '';
			if (this.src.slice(this.pos, this.pos + 3) === '...') {
				paramOut += '...';
				this.pos += 3;
				this.pos = this.skipWsAndCommentsAt(this.pos);
			}

			const ch = this.src.charCodeAt(this.pos);
			if (ch === 123 || ch === 91) {
				const close = ch === 123 ? 125 : 93;
				const endPat = this.skipBalancedAt(this.pos, ch, close);
				// Recursively transform defaults inside destructuring pattern.
				const sub = new TsxTransformer(this.src.slice(this.pos, endPat), {
					filename: this.filename,
					runtime: this.runtime,
					pragma: this.pragma,
					pragmaFrag: this.pragmaFrag,
					jsxHelper: this.jsxHelper,
					jsxsHelper: this.jsxsHelper,
					jsxDevHelper: this.jsxDevHelper,
					fragmentHelper: this.fragmentHelper,
					stripTypes: this.stripTypes,
					isTsx: this.isTsx,
				});
				paramOut += sub.transform();
				this.mergeUsage(sub);
				this.pos = endPat;
			} else {
				const id = this.readIdentAt(this.pos);
				if (id) {
					paramName = id.name;
					paramOut += id.name;
					this.pos = id.end;
				}
			}

			if (isCtorProp && collectConstructorProps && paramName) {
				collectConstructorProps.push({ name: paramName });
			}

			this.pos = this.skipWsAndCommentsAt(this.pos);
			// Optional parameter '?'
			if (
				this.stripTypes &&
				this.pos < endParen - 1 &&
				this.src.charCodeAt(this.pos) === 63
			) {
				this.pos++;
				this.pos = this.skipWsAndCommentsAt(this.pos);
			}
			// Parameter type annotation ': Type'
			if (
				this.stripTypes &&
				this.pos < endParen - 1 &&
				this.src.charCodeAt(this.pos) === 58
			) {
				this.pos = this.skipTypeExprAt(this.pos + 1, ',=)', true, false, false);
				this.pos = this.skipWsAndCommentsAt(this.pos);
			}
			// Default value '= expr'
			if (this.pos < endParen - 1 && this.src.charCodeAt(this.pos) === 61) {
				this.pos++;
				const defStart = this.pos;
				let depth = 0;
				while (this.pos < endParen - 1) {
					const c = this.src.charCodeAt(this.pos);
					if (c === 39 || c === 34) {
						this.pos = this.skipStringAt(this.pos);
						continue;
					}
					if (c === 96) {
						this.pos = this.skipTemplateRawAt(this.pos);
						continue;
					}
					if (c === 40 || c === 91 || c === 123) depth++;
					else if (c === 41 || c === 93 || c === 125) depth--;
					else if (c === 44 && depth === 0) break;
					this.pos++;
				}
				const defRaw = this.src.slice(defStart, this.pos).trim();
				const sub = new TsxTransformer(defRaw, {
					filename: this.filename,
					runtime: this.runtime,
					pragma: this.pragma,
					pragmaFrag: this.pragmaFrag,
					jsxHelper: this.jsxHelper,
					jsxsHelper: this.jsxsHelper,
					jsxDevHelper: this.jsxDevHelper,
					fragmentHelper: this.fragmentHelper,
					stripTypes: this.stripTypes,
					isTsx: this.isTsx,
				});
				paramOut += ` = ${sub.transform()}`;
				this.mergeUsage(sub);
			}

			params.push(paramOut);
			this.pos = this.skipWsAndCommentsAt(this.pos);
			if (this.pos < endParen - 1 && this.src.charCodeAt(this.pos) === 44) {
				this.pos++;
			}
		}

		this.pos = endParen;
		return `(${joinCommaSpace(params)})`;
	}

	private mergeUsage(other: TsxTransformer): void {
		if (other.usedJsx) this.usedJsx = true;
		if (other.usedJsxs) this.usedJsxs = true;
		if (other.usedJsxDev) this.usedJsxDev = true;
		if (other.usedFragment) this.usedFragment = true;
	}

	private transformSubExpression(raw: string): string {
		const sub = new TsxTransformer(raw, {
			filename: this.filename,
			runtime: this.runtime,
			pragma: this.pragma,
			pragmaFrag: this.pragmaFrag,
			jsxHelper: this.jsxHelper,
			jsxsHelper: this.jsxsHelper,
			jsxDevHelper: this.jsxDevHelper,
			fragmentHelper: this.fragmentHelper,
			stripTypes: this.stripTypes,
			isTsx: this.isTsx,
		});
		const out = sub.transform();
		this.mergeUsage(sub);
		return out;
	}

	/**
	 * Main recursive-descent loop over `this.src` up to `limit` (or until a
	 * matching closing brace when `stopOnCloseBrace` is set).
	 */
	private transformRange(
		limit: number,
		stopOnCloseBrace: number | null,
	): string {
		let out = '';
		let braceDepth = 0;

		while (this.pos < limit) {
			const ch = this.src.charCodeAt(this.pos);

			// Whitespace
			if (isWhitespace(ch)) {
				out += this.src[this.pos++];
				continue;
			}

			// Comments
			if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 47) {
				const start = this.pos;
				this.pos += 2;
				while (this.pos < limit && this.src.charCodeAt(this.pos) !== 10)
					this.pos++;
				out += this.src.slice(start, this.pos);
				continue;
			}
			if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 42) {
				const start = this.pos;
				this.pos += 2;
				while (
					this.pos < limit &&
					!(
						this.src.charCodeAt(this.pos) === 42 &&
						this.src.charCodeAt(this.pos + 1) === 47
					)
				) {
					this.pos++;
				}
				this.pos = Math.min(limit, this.pos + 2);
				out += this.src.slice(start, this.pos);
				continue;
			}

			// Strings
			if (ch === 39 || ch === 34) {
				const start = this.pos;
				this.pos = this.skipStringAt(this.pos);
				out += this.src.slice(start, this.pos);
				this.exprAllowed = false;
				this.lastKeyword = '';
				continue;
			}

			// Template literals (recursively transform ${...} expressions!)
			if (ch === 96) {
				out += this.transformTemplateLiteral();
				this.exprAllowed = false;
				this.lastKeyword = '';
				continue;
			}

			// Regex literal vs division
			if (ch === 47 && this.exprAllowed) {
				const start = this.pos;
				this.pos = this.skipRegexAt(this.pos);
				out += this.src.slice(start, this.pos);
				this.exprAllowed = false;
				this.lastKeyword = '';
				continue;
			}

			// Numbers
			if (
				(ch >= 48 && ch <= 57) ||
				(ch === 46 &&
					this.pos + 1 < limit &&
					this.src.charCodeAt(this.pos + 1) >= 48 &&
					this.src.charCodeAt(this.pos + 1) <= 57)
			) {
				const start = this.pos;
				this.pos++;
				while (this.pos < limit) {
					const c = this.src.charCodeAt(this.pos);
					if (
						isIdentPart(c) ||
						c === 46 ||
						((c === 43 || c === 45) &&
							(this.src.charCodeAt(this.pos - 1) === 101 ||
								this.src.charCodeAt(this.pos - 1) === 69))
					) {
						this.pos++;
					} else {
						break;
					}
				}
				out += this.src.slice(start, this.pos);
				this.exprAllowed = false;
				this.lastKeyword = '';
				continue;
			}

			// `<` : Generic arrow function, JSX element/fragment, or generic call type args
			if (ch === 60) {
				if (this.exprAllowed) {
					// 1. Check generic arrow function `<T,>(x: T) => ...`
					const genericArrow = this.matchGenericArrowAt(this.pos);
					if (genericArrow) {
						this.pos = genericArrow.afterAngle;
						continue;
					}
					// 2. JSX Element or Fragment
					if (this.isTsx) {
						out += this.parseJsxElement();
						this.exprAllowed = false;
						this.lastKeyword = '';
						continue;
					}
				} else if (this.stripTypes) {
					// Generic call or tagged template type arguments: `fn<A, B>(x)` / `new Map<K, V>()`
					const afterAngle = this.trySkipAngleBracketsAt(this.pos, true);
					if (afterAngle !== -1) {
						const next = this.skipWsAndCommentsAt(afterAngle);
						if (
							next < this.len &&
							(this.src.charCodeAt(next) === 40 ||
								this.src.charCodeAt(next) === 96)
						) {
							this.pos = afterAngle;
							continue;
						}
					}
				}
				// Regular `<`, `<=`, `<<`, `<<=`
				out += '<';
				this.pos++;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}

			// Postfix non-null assertion `!`
			if (ch === 33 && this.stripTypes && !this.exprAllowed) {
				if (this.src.charCodeAt(this.pos + 1) !== 61) {
					// Check no newline immediately before `!`
					let back = this.pos - 1;
					let sawNewline = false;
					while (back >= 0 && isWhitespace(this.src.charCodeAt(back))) {
						if (
							this.src.charCodeAt(back) === 10 ||
							this.src.charCodeAt(back) === 13
						) {
							sawNewline = true;
							break;
						}
						back--;
					}
					if (!sawNewline) {
						this.pos++;
						continue;
					}
				}
			}

			// Arrow function parameter list `(...): Ret =>`
			if (ch === 40) {
				if (this.exprAllowed && this.isArrowParenAt(this.pos)) {
					out += this.transformParamList();
					const afterWs = this.skipWsAndCommentsAt(this.pos);
					if (this.stripTypes && this.src.charCodeAt(afterWs) === 58) {
						this.pos = this.skipTypeExprAt(
							afterWs + 1,
							'{};',
							false,
							true,
							false,
						);
					}
					this.exprAllowed = false;
					this.lastKeyword = '';
					continue;
				}
				const isCtrl =
					this.lastKeyword === 'if' ||
					this.lastKeyword === 'while' ||
					this.lastKeyword === 'for' ||
					this.lastKeyword === 'switch' ||
					this.lastKeyword === 'with';
				this.parenStack.push(isCtrl ? 'ctrl' : 'expr');
				out += '(';
				this.pos++;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}

			if (ch === 41) {
				const kind = this.parenStack.pop() ?? 'expr';
				out += ')';
				this.pos++;
				this.exprAllowed = kind === 'ctrl';
				this.lastKeyword = '';
				continue;
			}

			if (ch === 123) {
				braceDepth++;
				out += '{';
				this.pos++;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}

			if (ch === 125) {
				if (stopOnCloseBrace !== null && braceDepth === stopOnCloseBrace) {
					return out;
				}
				braceDepth--;
				out += '}';
				this.pos++;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}

			if (ch === 91) {
				out += '[';
				this.pos++;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}

			if (ch === 93) {
				out += ']';
				this.pos++;
				this.exprAllowed = false;
				this.lastKeyword = '';
				continue;
			}

			// Identifiers and keywords
			if (isIdentStart(ch)) {
				const id = this.readIdentAt(this.pos)!;
				const word = id.name;

				if (this.stripTypes) {
					// `as Type` / `satisfies Type`
					if (word === 'as' || word === 'satisfies') {
						let back = this.pos - 1;
						let sawNewline = false;
						while (back >= 0 && isWhitespace(this.src.charCodeAt(back))) {
							if (
								this.src.charCodeAt(back) === 10 ||
								this.src.charCodeAt(back) === 13
							) {
								sawNewline = true;
								break;
							}
							back--;
						}
						const prevCh = back >= 0 ? this.src.charCodeAt(back) : 0;
						const canFollowExpr =
							!this.exprAllowed ||
							prevCh === 125 || // '}' (object literal)
							prevCh === 41 || // ')'
							prevCh === 93; // ']'
						if (!sawNewline && canFollowExpr) {
							this.pos = this.skipTypeExprAt(
								id.end,
								',);]}?:',
								true,
								true,
								true,
							);
							this.exprAllowed = false;
							this.lastKeyword = '';
							continue;
						}
					}

					// `import type ...` or `import { type A, b } from ...`
					if (word === 'import' && this.exprAllowed) {
						const handled = this.tryTransformImport(this.pos);
						if (handled !== null) {
							out += handled;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}

					// `export type ...`, `export interface ...`, `export [const] enum ...`, `export { type A, b }`
					if (word === 'export' && this.exprAllowed) {
						const handled = this.tryTransformExport(this.pos);
						if (handled !== null) {
							out += handled;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}

					// `interface Foo { ... }`
					if (word === 'interface' && this.exprAllowed) {
						const skipped = this.trySkipInterface(this.pos);
						if (skipped !== -1) {
							this.pos = skipped;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}

					// `type Foo = ...`
					if (word === 'type' && this.exprAllowed) {
						const skipped = this.trySkipTypeAlias(this.pos);
						if (skipped !== -1) {
							this.pos = skipped;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}

					// `declare ...`
					if (word === 'declare' && this.exprAllowed) {
						const skipped = this.trySkipDeclare(this.pos);
						if (skipped !== -1) {
							this.pos = skipped;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}

					// `const enum E { ... }` or `enum E { ... }`
					if (word === 'enum' && this.exprAllowed) {
						const enumCode = this.tryTransformEnum(this.pos, false);
						if (enumCode !== null) {
							out += enumCode;
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}
					if (word === 'const' && this.exprAllowed) {
						const afterConst = this.skipSpacesSameLineAt(id.end);
						const nextId = this.readIdentAt(afterConst);
						if (nextId && nextId.name === 'enum') {
							const enumCode = this.tryTransformEnum(afterConst, false);
							if (enumCode !== null) {
								out += enumCode;
								this.exprAllowed = true;
								this.lastKeyword = '';
								continue;
							}
						}
					}

					// `const` / `let` / `var` with type annotations: `const x: Type = ...`
					if (
						(word === 'const' || word === 'let' || word === 'var') &&
						this.exprAllowed
					) {
						out += this.transformVarDecl(word, id.end);
						this.exprAllowed = false;
						this.lastKeyword = '';
						continue;
					}

					// `function` with generic params, param types, return type, or overloads
					if (word === 'function') {
						out += this.transformFunction(id.end);
						this.exprAllowed = false;
						this.lastKeyword = '';
						continue;
					}

					// `abstract class` or `class`
					if (word === 'abstract' && this.exprAllowed) {
						const afterAbs = this.skipSpacesSameLineAt(id.end);
						const nextId = this.readIdentAt(afterAbs);
						if (nextId && nextId.name === 'class') {
							out += this.transformClass(nextId.end);
							this.exprAllowed = true;
							this.lastKeyword = '';
							continue;
						}
					}
					if (word === 'class') {
						out += this.transformClass(id.end);
						this.exprAllowed = false;
						this.lastKeyword = '';
						continue;
					}
				}

				out += word;
				this.pos = id.end;
				this.exprAllowed = isExprPrefixKeyword(word);
				this.lastKeyword = word;
				continue;
			}

			// Multi-char operators
			if (ch === 61 && this.src.charCodeAt(this.pos + 1) === 62) {
				out += '=>';
				this.pos += 2;
				this.exprAllowed = true;
				this.lastKeyword = '';
				continue;
			}
			if (
				(ch === 43 && this.src.charCodeAt(this.pos + 1) === 43) ||
				(ch === 45 && this.src.charCodeAt(this.pos + 1) === 45)
			) {
				out += this.src.slice(this.pos, this.pos + 2);
				this.pos += 2;
				// Postfix ++/-- keeps exprAllowed=false, prefix keeps exprAllowed=true.
				this.lastKeyword = '';
				continue;
			}

			out += this.src[this.pos++];
			this.exprAllowed = true;
			this.lastKeyword = '';
		}

		return out;
	}

	private transformTemplateLiteral(): string {
		let out = '`';
		this.pos++; // skip '`'
		while (this.pos < this.len) {
			const ch = this.src.charCodeAt(this.pos);
			if (ch === 92) {
				out += this.src.slice(this.pos, this.pos + 2);
				this.pos += 2;
				continue;
			}
			if (ch === 96) {
				out += '`';
				this.pos++;
				return out;
			}
			if (ch === 36 && this.src.charCodeAt(this.pos + 1) === 123) {
				out += '${';
				this.pos += 2;
				const prevExprAllowed = this.exprAllowed;
				this.exprAllowed = true;
				out += this.transformRange(this.len, 0);
				if (this.pos < this.len && this.src.charCodeAt(this.pos) === 125) {
					out += '}';
					this.pos++;
				}
				this.exprAllowed = prevExprAllowed;
				continue;
			}
			out += this.src[this.pos++];
		}
		return out;
	}

	// ---- TypeScript Construct Handlers ---------------------------------------

	private tryTransformImport(start: number): string | null {
		const p = this.skipWsAndCommentsAt(start + 6); // after 'import'
		// Dynamic import `import(...)` or `import.meta`
		if (
			p < this.len &&
			(this.src.charCodeAt(p) === 40 || this.src.charCodeAt(p) === 46)
		) {
			return null;
		}
		const firstId = this.readIdentAt(p);
		if (firstId && firstId.name === 'type') {
			const afterType = this.skipWsAndCommentsAt(firstId.end);
			const nextCh = this.src.charCodeAt(afterType);
			// `import type { ... } from '...'`, `import type Foo from '...'`, `import type * as ns from '...'`
			if (nextCh === 123 || nextCh === 42 || isIdentStart(nextCh)) {
				const nextId = this.readIdentAt(afterType);
				if (!nextId || nextId.name !== 'from') {
					this.pos = this.skipStatementEnd(afterType);
					return '';
				}
			}
		}

		// Check for inline `type` specifiers inside `import { type A, b } from '...'`
		const stmtEnd = this.skipStatementEnd(p);
		const stmt = this.src.slice(start, stmtEnd);
		const braceOpen = stmt.indexOf('{');
		const braceClose = stmt.indexOf('}');
		if (braceOpen === -1 || braceClose === -1 || braceClose < braceOpen) {
			return null;
		}
		const inside = stmt.slice(braceOpen + 1, braceClose);
		if (!INLINE_TYPE_SPEC_RE.test(inside)) {
			return null;
		}
		const keptText = filterTypeSpecifiers(inside);
		const beforeBrace = stmt.slice(0, braceOpen).trim();
		const afterBrace = stmt.slice(braceClose + 1);
		const hasDefault = DEFAULT_IMPORT_RE.test(beforeBrace);
		this.pos = stmtEnd;
		if (!keptText) {
			if (hasDefault) {
				const defName = beforeBrace
					.replace(IMPORT_PREFIX_RE, '')
					.slice(0, -1)
					.trim();
				return `import ${defName}${afterBrace}`;
			}
			return '';
		}
		return `${stmt.slice(0, braceOpen)}{ ${keptText} }${afterBrace}`;
	}

	private tryTransformExport(start: number): string | null {
		const p = this.skipWsAndCommentsAt(start + 6); // after 'export'
		const id = this.readIdentAt(p);
		if (!id) {
			// `export { type A, b }`
			if (this.src.charCodeAt(p) === 123) {
				const endBrace = this.skipBalancedAt(p, 123, 125);
				const inside = this.src.slice(p + 1, endBrace - 1);
				if (!INLINE_TYPE_SPEC_RE.test(inside)) return null;
				const stmtEnd = this.skipStatementEnd(endBrace);
				const tail = this.src.slice(endBrace, stmtEnd);
				const keptText = filterTypeSpecifiers(inside);
				this.pos = stmtEnd;
				if (!keptText) return '';
				return `export { ${keptText} }${tail}`;
			}
			return null;
		}

		if (id.name === 'interface') {
			const skipped = this.trySkipInterface(p);
			if (skipped !== -1) {
				this.pos = skipped;
				return '';
			}
		}

		if (id.name === 'type') {
			const afterType = this.skipWsAndCommentsAt(id.end);
			if (
				this.src.charCodeAt(afterType) === 123 ||
				this.src.charCodeAt(afterType) === 42
			) {
				// `export type { ... }` or `export type * from '...'`
				this.pos = this.skipStatementEnd(afterType);
				return '';
			}
			const skipped = this.trySkipTypeAlias(p);
			if (skipped !== -1) {
				this.pos = skipped;
				return '';
			}
		}

		if (id.name === 'declare') {
			const skipped = this.trySkipDeclare(p);
			if (skipped !== -1) {
				this.pos = skipped;
				return '';
			}
		}

		if (id.name === 'enum') {
			const enumCode = this.tryTransformEnum(p, true);
			if (enumCode !== null) return enumCode;
		}

		if (id.name === 'const') {
			const afterConst = this.skipSpacesSameLineAt(id.end);
			const nextId = this.readIdentAt(afterConst);
			if (nextId && nextId.name === 'enum') {
				const enumCode = this.tryTransformEnum(afterConst, true);
				if (enumCode !== null) return enumCode;
			}
		}

		if (id.name === 'default') {
			const afterDef = this.skipWsAndCommentsAt(id.end);
			const nextId = this.readIdentAt(afterDef);
			if (nextId && nextId.name === 'interface') {
				const skipped = this.trySkipInterface(afterDef);
				if (skipped !== -1) {
					this.pos = skipped;
					return '';
				}
			}
		}

		return null;
	}

	private trySkipInterface(start: number): number {
		let p = this.skipSpacesSameLineAt(start + 9); // after 'interface'
		const name = this.readIdentAt(p);
		if (!name) return -1;
		p = this.skipWsAndCommentsAt(name.end);
		if (this.src.charCodeAt(p) === 60) {
			const afterAngle = this.trySkipAngleBracketsAt(p, false);
			if (afterAngle === -1) return -1;
			p = this.skipWsAndCommentsAt(afterAngle);
		}
		const ext = this.readIdentAt(p);
		if (ext && ext.name === 'extends') {
			p = this.skipTypeExprAt(ext.end, '{', false, false, false);
			p = this.skipWsAndCommentsAt(p);
		}
		if (this.src.charCodeAt(p) !== 123) return -1;
		p = this.skipBalancedAt(p, 123, 125);
		return p;
	}

	private trySkipTypeAlias(start: number): number {
		let p = this.skipSpacesSameLineAt(start + 4); // after 'type'
		const name = this.readIdentAt(p);
		if (!name) return -1;
		p = this.skipWsAndCommentsAt(name.end);
		if (this.src.charCodeAt(p) === 60) {
			const afterAngle = this.trySkipAngleBracketsAt(p, false);
			if (afterAngle === -1) return -1;
			p = this.skipWsAndCommentsAt(afterAngle);
		}
		if (this.src.charCodeAt(p) !== 61 || this.src.charCodeAt(p + 1) === 61) {
			return -1;
		}
		p = this.skipTypeExprAt(p + 1, ';', false, false, true);
		const afterWs = this.skipSpacesSameLineAt(p);
		if (afterWs < this.len && this.src.charCodeAt(afterWs) === 59) {
			p = afterWs + 1;
		}
		return p;
	}

	private trySkipDeclare(start: number): number {
		const p = this.skipSpacesSameLineAt(start + 7); // after 'declare'
		const id = this.readIdentAt(p);
		if (!id) return -1;
		if (
			id.name === 'interface' ||
			id.name === 'type' ||
			id.name === 'const' ||
			id.name === 'let' ||
			id.name === 'var' ||
			id.name === 'function' ||
			id.name === 'class' ||
			id.name === 'abstract' ||
			id.name === 'enum' ||
			id.name === 'namespace' ||
			id.name === 'module' ||
			id.name === 'global'
		) {
			return this.skipDeclarationBlockOrStmt(id.end);
		}
		return -1;
	}

	private skipDeclarationBlockOrStmt(p: number): number {
		while (p < this.len) {
			const ch = this.src.charCodeAt(p);
			if (ch === 39 || ch === 34) {
				p = this.skipStringAt(p);
				continue;
			}
			if (ch === 123) {
				return this.skipBalancedAt(p, 123, 125);
			}
			if (ch === 59) {
				return p + 1;
			}
			if (ch === 10) {
				// If next non-ws token is '{', keep going to consume block.
				const next = this.skipWsAndCommentsAt(p);
				if (next < this.len && this.src.charCodeAt(next) === 123) {
					return this.skipBalancedAt(next, 123, 125);
				}
				return p;
			}
			p++;
		}
		return p;
	}

	private skipStatementEnd(p: number): number {
		let parenDepth = 0;
		let braceDepth = 0;
		let bracketDepth = 0;
		while (p < this.len) {
			const ch = this.src.charCodeAt(p);
			if (ch === 39 || ch === 34) {
				p = this.skipStringAt(p);
				continue;
			}
			if (ch === 96) {
				p = this.skipTemplateRawAt(p);
				continue;
			}
			if (ch === 40) parenDepth++;
			else if (ch === 41) parenDepth--;
			else if (ch === 123) braceDepth++;
			else if (ch === 125) braceDepth--;
			else if (ch === 91) bracketDepth++;
			else if (ch === 93) bracketDepth--;
			else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
				if (ch === 59) return p + 1;
				if (ch === 10 || ch === 13) return p;
			}
			p++;
		}
		return p;
	}

	private tryTransformEnum(
		enumKwStart: number,
		isExported: boolean,
	): string | null {
		let p = this.skipSpacesSameLineAt(enumKwStart + 4); // after 'enum'
		const nameId = this.readIdentAt(p);
		if (!nameId) return null;
		p = this.skipWsAndCommentsAt(nameId.end);
		if (this.src.charCodeAt(p) !== 123) return null;
		const endBrace = this.skipBalancedAt(p, 123, 125);
		const body = this.src.slice(p + 1, endBrace - 1);

		// Parse comma-separated enum members.
		const members: Array<{ key: string; init?: string }> = [];
		let idx = 0;
		const blen = body.length;
		while (idx < blen) {
			while (idx < blen && isWhitespace(body.charCodeAt(idx))) idx++;
			if (idx >= blen) break;
			if (body.charCodeAt(idx) === 47 && body.charCodeAt(idx + 1) === 47) {
				while (idx < blen && body.charCodeAt(idx) !== 10) idx++;
				continue;
			}
			if (body.charCodeAt(idx) === 47 && body.charCodeAt(idx + 1) === 42) {
				const close = body.indexOf('*/', idx + 2);
				idx = close === -1 ? blen : close + 2;
				continue;
			}
			let key: string;
			const ch = body.charCodeAt(idx);
			if (ch === 39 || ch === 34) {
				const q = ch;
				idx++;
				const ks = idx;
				while (idx < blen && body.charCodeAt(idx) !== q) {
					if (body.charCodeAt(idx) === 92) idx++;
					idx++;
				}
				key = body.slice(ks, idx);
				idx++;
			} else if (isIdentStart(ch)) {
				const ks = idx;
				while (idx < blen && isIdentPart(body.charCodeAt(idx))) idx++;
				key = body.slice(ks, idx);
			} else {
				idx++;
				continue;
			}

			while (idx < blen && isWhitespace(body.charCodeAt(idx))) idx++;
			let init: string | undefined;
			if (idx < blen && body.charCodeAt(idx) === 61) {
				idx++;
				const is = idx;
				let depth = 0;
				while (idx < blen) {
					const c = body.charCodeAt(idx);
					if (c === 39 || c === 34) {
						const q = c;
						idx++;
						while (idx < blen && body.charCodeAt(idx) !== q) {
							if (body.charCodeAt(idx) === 92) idx++;
							idx++;
						}
						idx++;
						continue;
					}
					if (c === 40 || c === 91 || c === 123) depth++;
					else if (c === 41 || c === 93 || c === 125) depth--;
					else if (c === 44 && depth === 0) break;
					idx++;
				}
				init = body.slice(is, idx).trim();
			}
			members.push({ key, init });
			if (idx < blen && body.charCodeAt(idx) === 44) idx++;
		}

		const enumName = nameId.name;
		const lines: string[] = [];
		let nextNum: number | null = 0;
		for (const m of members) {
			const keyJson = JSON.stringify(m.key);
			if (m.init !== undefined) {
				const transformedInit = this.transformSubExpression(m.init);
				const isStringLit =
					(transformedInit.startsWith("'") && transformedInit.endsWith("'")) ||
					(transformedInit.startsWith('"') && transformedInit.endsWith('"'));
				if (isStringLit) {
					lines.push(`\t${enumName}[${keyJson}] = ${transformedInit};`);
					nextNum = null;
				} else {
					const parsedNum = Number(transformedInit);
					if (
						Number.isFinite(parsedNum) &&
						isEnumNumericLiteral(transformedInit)
					) {
						lines.push(
							`\t${enumName}[${enumName}[${keyJson}] = ${transformedInit}] = ${keyJson};`,
						);
						nextNum = parsedNum + 1;
					} else {
						lines.push(
							`\t${enumName}[${enumName}[${keyJson}] = ${transformedInit}] = ${keyJson};`,
						);
						nextNum = null;
					}
				}
			} else {
				const val: number = nextNum ?? 0;
				lines.push(
					`\t${enumName}[${enumName}[${keyJson}] = ${val}] = ${keyJson};`,
				);
				nextNum = val + 1;
			}
		}

		this.pos = endBrace;
		const declPrefix = isExported ? 'export var' : 'var';
		return `${declPrefix} ${enumName};\n(function (${enumName}) {\n${joinNewline(lines)}\n})(${enumName} || (${enumName} = {}));`;
	}

	private transformVarDecl(keyword: string, afterKw: number): string {
		let out = keyword;
		this.pos = afterKw;

		// Preserve whitespace after keyword
		while (this.pos < this.len && isWhitespace(this.src.charCodeAt(this.pos))) {
			out += this.src[this.pos++];
		}

		// Parse binding target: identifier, object destructuring, or array destructuring.
		const ch = this.src.charCodeAt(this.pos);
		if (ch === 123 || ch === 91) {
			const close = ch === 123 ? 125 : 93;
			const endPat = this.skipBalancedAt(this.pos, ch, close);
			out += this.transformSubExpression(this.src.slice(this.pos, endPat));
			this.pos = endPat;
		} else {
			const id = this.readIdentAt(this.pos);
			if (!id) return out;
			out += id.name;
			this.pos = id.end;
		}

		// Check for definite assignment `!:` or type annotation `:`
		const afterTarget = this.skipSpacesSameLineAt(this.pos);
		if (
			this.src.charCodeAt(afterTarget) === 33 &&
			this.src.charCodeAt(afterTarget + 1) === 58
		) {
			this.pos = this.skipTypeExprAt(
				afterTarget + 2,
				'=;,)',
				true,
				false,
				true,
			);
		} else if (this.src.charCodeAt(afterTarget) === 58) {
			this.pos = this.skipTypeExprAt(
				afterTarget + 1,
				'=;,)',
				true,
				false,
				true,
			);
		}
		return out;
	}

	private transformFunction(afterFnKw: number): string {
		let out = 'function';
		this.pos = afterFnKw;

		while (this.pos < this.len && isWhitespace(this.src.charCodeAt(this.pos))) {
			out += this.src[this.pos++];
		}
		if (this.src.charCodeAt(this.pos) === 42) {
			// Generator `function*`
			out += '*';
			this.pos++;
			while (
				this.pos < this.len &&
				isWhitespace(this.src.charCodeAt(this.pos))
			) {
				out += this.src[this.pos++];
			}
		}

		const nameId = this.readIdentAt(this.pos);
		if (nameId) {
			out += nameId.name;
			this.pos = nameId.end;
		}

		const afterName = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(afterName) === 60) {
			const afterAngle = this.trySkipAngleBracketsAt(afterName, false);
			if (afterAngle !== -1) {
				this.pos = afterAngle;
			}
		}

		const beforeParen = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(beforeParen) === 40) {
			this.pos = beforeParen;
			out += this.transformParamList();
		}

		const afterParams = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(afterParams) === 58) {
			this.pos = this.skipTypeExprAt(afterParams + 1, '{;', false, false, true);
		}

		// If this is a TypeScript overload signature (no `{` body, ends with `;` or newline), strip it!
		const afterRet = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(afterRet) === 59) {
			this.pos = afterRet + 1;
			return '';
		}
		if (this.src.charCodeAt(afterRet) !== 123) {
			return '';
		}
		return out;
	}

	private transformClass(afterClassKw: number): string {
		let out = 'class';
		this.pos = afterClassKw;

		while (this.pos < this.len && isWhitespace(this.src.charCodeAt(this.pos))) {
			out += this.src[this.pos++];
		}

		const nameId = this.readIdentAt(this.pos);
		if (nameId && nameId.name !== 'extends' && nameId.name !== 'implements') {
			out += nameId.name;
			this.pos = nameId.end;
		}

		// Strip class generic parameters `<T>`
		let p = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(p) === 60) {
			const afterAngle = this.trySkipAngleBracketsAt(p, false);
			if (afterAngle !== -1) {
				this.pos = afterAngle;
				p = this.skipWsAndCommentsAt(this.pos);
			}
		}

		// Handle `extends Base<T>`
		const maybeExt = this.readIdentAt(p);
		if (maybeExt && maybeExt.name === 'extends') {
			out += ' extends ';
			this.pos = this.skipWsAndCommentsAt(maybeExt.end);
			// Read base expression up to `<`, `implements`, or `{`
			const baseStart = this.pos;
			while (this.pos < this.len) {
				const c = this.src.charCodeAt(this.pos);
				if (c === 60 || c === 123) break;
				const id = this.readIdentAt(this.pos);
				if (id && id.name === 'implements') break;
				this.pos++;
			}
			out += this.src.slice(baseStart, this.pos).trim();
			p = this.skipWsAndCommentsAt(this.pos);
			if (this.src.charCodeAt(p) === 60) {
				const afterAngle = this.trySkipAngleBracketsAt(p, false);
				if (afterAngle !== -1) {
					this.pos = afterAngle;
					p = this.skipWsAndCommentsAt(this.pos);
				}
			}
		}

		// Strip `implements A, B<T>`
		const maybeImpl = this.readIdentAt(p);
		if (maybeImpl && maybeImpl.name === 'implements') {
			this.pos = this.skipTypeExprAt(maybeImpl.end, '{', false, false, false);
			p = this.skipWsAndCommentsAt(this.pos);
		}

		if (this.src.charCodeAt(p) !== 123) {
			return out;
		}

		// Transform class body members
		const endBrace = this.skipBalancedAt(p, 123, 125);
		this.pos = p + 1;
		out += ' {';

		while (this.pos < endBrace - 1) {
			const wsStart = this.pos;
			this.pos = this.skipWsAndCommentsAt(this.pos);
			out += this.src.slice(wsStart, this.pos);
			if (this.pos >= endBrace - 1) break;

			if (this.src.charCodeAt(this.pos) === 59) {
				out += ';';
				this.pos++;
				continue;
			}

			// Strip TS member modifiers (`public`, `private`, `protected`, `readonly`, `override`, `abstract`, `declare`)
			let isAbstract = false;
			let isDeclare = false;
			let isStatic = false;
			let isAsync = false;
			let accessor = '';
			while (this.pos < endBrace - 1) {
				const id = this.readIdentAt(this.pos);
				if (!id) break;
				const next = this.skipWsAndCommentsAt(id.end);
				const nextCh = this.src.charCodeAt(next);
				const isFollowedByMember =
					next < endBrace - 1 &&
					nextCh !== 40 &&
					nextCh !== 58 &&
					nextCh !== 61 &&
					nextCh !== 59 &&
					nextCh !== 63;
				if (!isFollowedByMember) break;
				if (
					id.name === 'public' ||
					id.name === 'private' ||
					id.name === 'protected' ||
					id.name === 'readonly' ||
					id.name === 'override'
				) {
					this.pos = next;
					continue;
				}
				if (id.name === 'abstract') {
					isAbstract = true;
					this.pos = next;
					continue;
				}
				if (id.name === 'declare') {
					isDeclare = true;
					this.pos = next;
					continue;
				}
				if (id.name === 'static') {
					isStatic = true;
					this.pos = next;
					continue;
				}
				if (id.name === 'async') {
					isAsync = true;
					this.pos = next;
					continue;
				}
				if (id.name === 'get' || id.name === 'set') {
					accessor = id.name;
					this.pos = next;
					continue;
				}
				break;
			}

			// Read member name (identifier, `#private`, `[computed]`, string, or number)
			let memberName: string;
			const mch = this.src.charCodeAt(this.pos);
			if (mch === 35) {
				const id = this.readIdentAt(this.pos + 1);
				memberName = id ? `#${id.name}` : '#';
				this.pos = id ? id.end : this.pos + 1;
			} else if (mch === 91) {
				const endBr = this.skipBalancedAt(this.pos, 91, 93);
				memberName = this.transformSubExpression(
					this.src.slice(this.pos, endBr),
				);
				this.pos = endBr;
			} else if (mch === 39 || mch === 34) {
				const endStr = this.skipStringAt(this.pos);
				memberName = this.src.slice(this.pos, endStr);
				this.pos = endStr;
			} else if (mch === 42) {
				// Generator method
				this.pos++;
				const id = this.readIdentAt(this.skipWsAndCommentsAt(this.pos));
				memberName = `*${id ? id.name : ''}`;
				this.pos = id ? id.end : this.pos;
			} else {
				const id = this.readIdentAt(this.pos);
				if (id) {
					memberName = id.name;
					this.pos = id.end;
				} else {
					out += this.src[this.pos++];
					continue;
				}
			}

			this.pos = this.skipWsAndCommentsAt(this.pos);
			// Strip member generic params `<T>`
			if (this.src.charCodeAt(this.pos) === 60) {
				const afterAngle = this.trySkipAngleBracketsAt(this.pos, false);
				if (afterAngle !== -1) {
					this.pos = this.skipWsAndCommentsAt(afterAngle);
				}
			}

			// Method or constructor
			if (this.src.charCodeAt(this.pos) === 40) {
				const ctorProps: Array<{ name: string }> = [];
				const paramsOut = this.transformParamList(
					memberName === 'constructor' ? ctorProps : undefined,
				);
				this.pos = this.skipWsAndCommentsAt(this.pos);
				if (this.src.charCodeAt(this.pos) === 58) {
					this.pos = this.skipTypeExprAt(
						this.pos + 1,
						'{;',
						false,
						false,
						true,
					);
					this.pos = this.skipWsAndCommentsAt(this.pos);
				}
				if (this.src.charCodeAt(this.pos) === 123) {
					const bodyEnd = this.skipBalancedAt(this.pos, 123, 125);
					const bodyInner = this.transformSubExpression(
						this.src.slice(this.pos + 1, bodyEnd - 1),
					);
					this.pos = bodyEnd;
					if (!isAbstract && !isDeclare) {
						let prefix = isStatic ? 'static' : '';
						if (isAsync) prefix = prefix ? `${prefix} async` : 'async';
						if (accessor) prefix = prefix ? `${prefix} ${accessor}` : accessor;
						let propAssigns = '';
						if (ctorProps.length > 0) {
							for (let p = 0; p < ctorProps.length; p++) {
								const name = ctorProps[p].name;
								propAssigns += `\n\t\tthis.${name} = ${name};`;
							}
						}
						out += `${prefix ? `${prefix} ` : ''}${memberName}${paramsOut} {${propAssigns}${bodyInner}}`;
					}
				} else if (this.src.charCodeAt(this.pos) === 59) {
					this.pos++;
				}
				continue;
			}

			// Class field (optional `?` or definite `!`, `: Type`, `= init`)
			if (
				this.src.charCodeAt(this.pos) === 63 ||
				this.src.charCodeAt(this.pos) === 33
			) {
				this.pos = this.skipWsAndCommentsAt(this.pos + 1);
			}
			if (this.src.charCodeAt(this.pos) === 58) {
				this.pos = this.skipTypeExprAt(
					this.pos + 1,
					'=;\n}',
					true,
					false,
					true,
				);
				this.pos = this.skipWsAndCommentsAt(this.pos);
			}
			let initOut = '';
			if (this.src.charCodeAt(this.pos) === 61) {
				this.pos++;
				const initEnd = this.skipStatementEnd(this.pos);
				const slice = this.src.slice(this.pos, initEnd);
				let ie = slice.length;
				while (ie > 0) {
					const c = slice.charCodeAt(ie - 1);
					if (
						c !== 32 &&
						c !== 9 &&
						c !== 10 &&
						c !== 13 &&
						c !== 12 &&
						c !== 11
					) {
						break;
					}
					ie--;
				}
				if (ie > 0 && slice.charCodeAt(ie - 1) === 59) {
					ie--;
					while (ie > 0) {
						const c = slice.charCodeAt(ie - 1);
						if (
							c !== 32 &&
							c !== 9 &&
							c !== 10 &&
							c !== 13 &&
							c !== 12 &&
							c !== 11
						) {
							break;
						}
						ie--;
					}
				}
				let ist = 0;
				while (ist < ie) {
					const c = slice.charCodeAt(ist);
					if (
						c !== 32 &&
						c !== 9 &&
						c !== 10 &&
						c !== 13 &&
						c !== 12 &&
						c !== 11
					) {
						break;
					}
					ist++;
				}
				const initRaw = slice.slice(ist, ie);
				initOut = ` = ${this.transformSubExpression(initRaw)}`;
				this.pos = initEnd;
			} else if (this.src.charCodeAt(this.pos) === 59) {
				this.pos++;
			}

			if (!isAbstract && !isDeclare) {
				out += `${isStatic ? 'static ' : ''}${memberName}${initOut};`;
			}
		}

		this.pos = endBrace;
		out += '}';
		return out;
	}

	// ---- JSX Element & Fragment Parser ---------------------------------------

	private parseJsxElement(): string {
		const startOffset = this.pos;
		this.pos++; // skip '<'

		// Check Fragment `<>...</>`
		const afterLt = this.skipWsAndCommentsAt(this.pos);
		if (this.src.charCodeAt(afterLt) === 62) {
			this.pos = afterLt + 1;
			const children = this.parseJsxChildren('');
			return this.emitJsxCall(null, [], children, startOffset);
		}

		// Parse opening tag name (supports `div`, `App`, `UI.Button`, `svg:path`, `my-el`)
		const tagName = this.readJsxTagName();
		if (!tagName) {
			// Fallback: not valid JSX, emit literal '<'
			return '<';
		}

		// Optional TypeScript generic component type arguments: `<List<Item> ... />`
		if (this.stripTypes) {
			const maybeGeneric = this.skipWsAndCommentsAt(this.pos);
			if (this.src.charCodeAt(maybeGeneric) === 60) {
				const afterAngle = this.trySkipAngleBracketsAt(maybeGeneric, false);
				if (afterAngle !== -1) {
					this.pos = afterAngle;
				}
			}
		}

		// Parse JSX attributes
		const attrs = this.parseJsxAttributes();

		this.pos = this.skipWsAndCommentsAt(this.pos);
		let children: string[] = [];
		if (
			this.src.charCodeAt(this.pos) === 47 &&
			this.src.charCodeAt(this.pos + 1) === 62
		) {
			// Self-closing `/>`
			this.pos += 2;
		} else if (this.src.charCodeAt(this.pos) === 62) {
			this.pos++; // skip '>'
			children = this.parseJsxChildren(tagName);
		}

		return this.emitJsxCall(tagName, attrs, children, startOffset);
	}

	private readJsxTagName(): string {
		let name = '';
		if (this.pos >= this.len || !isIdentStart(this.src.charCodeAt(this.pos))) {
			return '';
		}
		while (this.pos < this.len) {
			const ch = this.src.charCodeAt(this.pos);
			if (isJsxNamePart(ch) || ch === 46 || ch === 58) {
				name += this.src[this.pos++];
			} else {
				break;
			}
		}
		return name;
	}

	private parseJsxAttributes(): Array<
		| { kind: 'prop'; name: string; value: string }
		| { kind: 'spread'; expr: string }
	> {
		const attrs: Array<
			| { kind: 'prop'; name: string; value: string }
			| { kind: 'spread'; expr: string }
		> = [];

		while (this.pos < this.len) {
			this.pos = this.skipWsAndCommentsAt(this.pos);
			const ch = this.src.charCodeAt(this.pos);
			if (
				ch === 62 ||
				(ch === 47 && this.src.charCodeAt(this.pos + 1) === 62)
			) {
				break;
			}

			// Spread prop `{...expr}`
			if (ch === 123) {
				const endBrace = this.skipBalancedAt(this.pos, 123, 125);
				const inner = this.src.slice(this.pos + 1, endBrace - 1).trim();
				this.pos = endBrace;
				if (inner.startsWith('...')) {
					const expr = this.transformSubExpression(inner.slice(3).trim());
					attrs.push({ kind: 'spread', expr });
				}
				continue;
			}

			// Named attribute (supports `data-id`, `aria-label`, `xlink:href`)
			if (!isIdentStart(ch)) {
				this.pos++;
				continue;
			}
			const nameStart = this.pos;
			while (
				this.pos < this.len &&
				(isJsxNamePart(this.src.charCodeAt(this.pos)) ||
					this.src.charCodeAt(this.pos) === 58)
			) {
				this.pos++;
			}
			const attrName = this.src.slice(nameStart, this.pos);
			this.pos = this.skipWsAndCommentsAt(this.pos);

			if (this.src.charCodeAt(this.pos) !== 61) {
				// Boolean shorthand prop (`<input disabled />`)
				attrs.push({ kind: 'prop', name: attrName, value: 'true' });
				continue;
			}
			this.pos++; // skip '='
			this.pos = this.skipWsAndCommentsAt(this.pos);

			const vch = this.src.charCodeAt(this.pos);
			if (vch === 39 || vch === 34) {
				const endStr = this.skipStringAt(this.pos);
				const rawStr = this.src.slice(this.pos + 1, endStr - 1);
				this.pos = endStr;
				attrs.push({
					kind: 'prop',
					name: attrName,
					value: JSON.stringify(decodeJsxEntities(rawStr)),
				});
			} else if (vch === 123) {
				const endBrace = this.skipBalancedAt(this.pos, 123, 125);
				const inner = this.src.slice(this.pos + 1, endBrace - 1).trim();
				this.pos = endBrace;
				attrs.push({
					kind: 'prop',
					name: attrName,
					value: this.transformSubExpression(inner),
				});
			} else if (vch === 60) {
				// Nested JSX element as attribute value
				attrs.push({
					kind: 'prop',
					name: attrName,
					value: this.parseJsxElement(),
				});
			}
		}

		return attrs;
	}

	private parseJsxChildren(expectedClosingTag: string): string[] {
		const children: string[] = [];

		while (this.pos < this.len) {
			const ch = this.src.charCodeAt(this.pos);

			// Closing tag `</Tag>` or `</>`
			if (ch === 60 && this.src.charCodeAt(this.pos + 1) === 47) {
				this.pos += 2;
				this.pos = this.skipWsAndCommentsAt(this.pos);
				if (expectedClosingTag) {
					this.readJsxTagName();
					this.pos = this.skipWsAndCommentsAt(this.pos);
				}
				if (this.src.charCodeAt(this.pos) === 62) {
					this.pos++;
				}
				break;
			}

			// Nested JSX element or fragment
			if (ch === 60) {
				children.push(this.parseJsxElement());
				continue;
			}

			// JSX expression container `{expr}` or comment `{/* ... */}`
			if (ch === 123) {
				const endBrace = this.skipBalancedAt(this.pos, 123, 125);
				const inner = this.src.slice(this.pos + 1, endBrace - 1);
				this.pos = endBrace;
				const stripped = this.stripCommentsOnly(inner).trim();
				if (stripped.length > 0) {
					children.push(this.transformSubExpression(inner.trim()));
				}
				continue;
			}

			// JSX text node
			const textStart = this.pos;
			while (
				this.pos < this.len &&
				this.src.charCodeAt(this.pos) !== 60 &&
				this.src.charCodeAt(this.pos) !== 123
			) {
				this.pos++;
			}
			const rawText = this.src.slice(textStart, this.pos);
			const cleaned = this.cleanJsxText(rawText);
			if (cleaned.length > 0) {
				children.push(JSON.stringify(cleaned));
			}
		}

		return children;
	}

	private stripCommentsOnly(code: string): string {
		let slash = code.indexOf('/');
		if (slash === -1) return code;
		const len = code.length;
		let out = '';
		let last = 0;
		while (slash !== -1 && slash + 1 < len) {
			const next = code.charCodeAt(slash + 1);
			if (next === 42) {
				const close = code.indexOf('*/', slash + 2);
				if (close !== -1) {
					out += code.slice(last, slash);
					last = close + 2;
					slash = code.indexOf('/', last);
					continue;
				}
				slash = code.indexOf('/', slash + 1);
			} else if (next === 47) {
				out += code.slice(last, slash);
				const nl = code.indexOf('\n', slash + 2);
				if (nl === -1) return out;
				last = nl;
				slash = code.indexOf('/', last);
			} else {
				slash = code.indexOf('/', slash + 1);
			}
		}
		return last === 0 ? code : out + code.slice(last);
	}

	private cleanJsxText(raw: string): string {
		if (!raw.includes('\n') && !raw.includes('\r')) {
			return decodeJsxEntities(raw);
		}
		const len = raw.length;
		let out = '';
		let pos = 0;
		let lineIdx = 0;
		while (pos <= len) {
			let end = pos;
			while (end < len) {
				const c = raw.charCodeAt(end);
				if (c === 10 || c === 13) break;
				end++;
			}
			const isLast = end === len;
			let s = pos;
			let e = end;
			if (lineIdx !== 0) {
				while (s < e) {
					const c = raw.charCodeAt(s);
					if (c !== 32 && c !== 9) break;
					s++;
				}
			}
			if (!isLast) {
				while (e > s) {
					const c = raw.charCodeAt(e - 1);
					if (c !== 32 && c !== 9) break;
					e--;
				}
			}
			if (e > s) {
				let piece = raw.slice(s, e);
				if (piece.indexOf('\t') !== -1) {
					let rep = '';
					let ts = 0;
					for (let ti = 0; ti < piece.length; ti++) {
						if (piece.charCodeAt(ti) === 9) {
							rep += piece.slice(ts, ti) + ' ';
							ts = ti + 1;
						}
					}
					piece = rep + piece.slice(ts);
				}
				out = out.length === 0 ? piece : out + ' ' + piece;
			}
			if (isLast) break;
			pos =
				raw.charCodeAt(end) === 13 &&
				end + 1 < len &&
				raw.charCodeAt(end + 1) === 10
					? end + 2
					: end + 1;
			lineIdx++;
		}
		return decodeJsxEntities(out);
	}

	private formatPropKey(name: string): string {
		return isValidJsIdentifier(name) ? name : JSON.stringify(name);
	}

	private buildPropsExpression(
		attrs: Array<
			| { kind: 'prop'; name: string; value: string }
			| { kind: 'spread'; expr: string }
		>,
		extraProps: Array<{ name: string; value: string }>,
		allowNullWhenEmpty: boolean,
	): string {
		let body = '';
		let hasSpread = false;
		for (let i = 0; i < attrs.length; i++) {
			const a = attrs[i];
			if (a.kind === 'spread') {
				hasSpread = true;
				break;
			}
			const pair = `${this.formatPropKey(a.name)}: ${a.value}`;
			body = body ? `${body}, ${pair}` : pair;
		}
		if (!hasSpread) {
			for (let i = 0; i < extraProps.length; i++) {
				const ep = extraProps[i];
				const pair = `${this.formatPropKey(ep.name)}: ${ep.value}`;
				body = body ? `${body}, ${pair}` : pair;
			}
			if (!body) {
				return allowNullWhenEmpty ? 'null' : '{}';
			}
			return `{ ${body} }`;
		}

		// Use Object.assign({}, ...) so output executes cleanly in BytecodeEngine Tier 1 & Tier 2 JIT.
		const args: string[] = ['{}'];
		let pending: string[] = [];
		const flushPending = (): void => {
			if (pending.length > 0) {
				args.push(`{ ${joinCommaSpace(pending)} }`);
				pending = [];
			}
		};

		for (const a of attrs) {
			if (a.kind === 'spread') {
				flushPending();
				args.push(a.expr);
			} else {
				pending.push(`${this.formatPropKey(a.name)}: ${a.value}`);
			}
		}
		for (const ep of extraProps) {
			pending.push(`${this.formatPropKey(ep.name)}: ${ep.value}`);
		}
		flushPending();

		return `Object.assign(${joinCommaSpace(args)})`;
	}

	private emitJsxCall(
		tagName: string | null,
		attrs: Array<
			| { kind: 'prop'; name: string; value: string }
			| { kind: 'spread'; expr: string }
		>,
		children: string[],
		startOffset: number,
	): string {
		const isFragment = tagName === null;
		let tagExpr: string;
		if (isFragment) {
			if (this.runtime === 'classic') {
				tagExpr = this.pragmaFrag;
			} else {
				this.usedFragment = true;
				tagExpr = this.fragmentHelper;
			}
		} else if (
			tagName.includes('.') ||
			(tagName.charCodeAt(0) >= 65 && tagName.charCodeAt(0) <= 90) ||
			tagName.charCodeAt(0) === 95 ||
			tagName.charCodeAt(0) === 36
		) {
			tagExpr = tagName;
		} else {
			// Intrinsic HTML, SVG, MathML, or namespaced tag
			tagExpr = JSON.stringify(tagName);
		}

		if (this.runtime === 'classic') {
			const propsExpr = this.buildPropsExpression(attrs, [], true);
			if (children.length === 0) {
				return `${this.pragma}(${tagExpr}, ${propsExpr})`;
			}
			return `${this.pragma}(${tagExpr}, ${propsExpr}, ${joinCommaSpace(children)})`;
		}

		// Automatic or automatic-dev runtime: extract static `key` prop if not overridden by later spread.
		let keyExpr: string | undefined;
		let keyIndex = -1;
		let spreadAfterKey = false;
		for (let i = 0; i < attrs.length; i++) {
			const a = attrs[i];
			if (a.kind === 'prop' && a.name === 'key') {
				keyIndex = i;
				keyExpr = a.value;
				spreadAfterKey = false;
			} else if (a.kind === 'spread' && keyIndex !== -1) {
				spreadAfterKey = true;
			}
		}

		let filteredAttrs = attrs;
		if (keyIndex !== -1 && !spreadAfterKey) {
			const n = attrs.length;
			const next = new Array(n - 1);
			let w = 0;
			for (let i = 0; i < n; i++) {
				if (i !== keyIndex) next[w++] = attrs[i];
			}
			filteredAttrs = next;
		}

		const extraProps: Array<{ name: string; value: string }> = [];
		const isStaticChildren = children.length > 1;
		if (children.length === 1) {
			extraProps.push({ name: 'children', value: children[0] });
		} else if (children.length > 1) {
			extraProps.push({
				name: 'children',
				value: `[${joinCommaSpace(children)}]`,
			});
		}

		const propsExpr = this.buildPropsExpression(
			filteredAttrs,
			extraProps,
			false,
		);

		if (this.runtime === 'automatic-dev') {
			this.usedJsxDev = true;
			const { line, col } = this.getLineCol(startOffset);
			const keyArg =
				keyExpr !== undefined && !spreadAfterKey ? keyExpr : 'void 0';
			const sourceArg = `{ fileName: ${JSON.stringify(this.filename)}, lineNumber: ${line}, columnNumber: ${col} }`;
			return `${this.jsxDevHelper}(${tagExpr}, ${propsExpr}, ${keyArg}, ${isStaticChildren ? 'true' : 'false'}, ${sourceArg}, this)`;
		}

		const helper = isStaticChildren ? this.jsxsHelper : this.jsxHelper;
		if (isStaticChildren) this.usedJsxs = true;
		else this.usedJsx = true;

		if (keyExpr !== undefined && !spreadAfterKey) {
			return `${helper}(${tagExpr}, ${propsExpr}, ${keyExpr})`;
		}
		return `${helper}(${tagExpr}, ${propsExpr})`;
	}
}

// ---- Fast Refresh AST-light Component & Hook Signature Instrumentation -------

const INLINE_TYPE_SPEC_RE = /\btype\s+[A-Za-z_$]/;
const TYPE_SPEC_START_RE = /^type\s+[A-Za-z_$]/;
const DEFAULT_IMPORT_RE = /^import\s+[A-Za-z_$][A-Za-z0-9_$]*\s*,$/;
const IMPORT_PREFIX_RE = /^import\s+/;

function filterTypeSpecifiers(inside: string): string {
	const len = inside.length;
	let pos = 0;
	let out = '';
	while (pos < len) {
		let comma = inside.indexOf(',', pos);
		if (comma === -1) comma = len;
		let s = pos;
		let e = comma;
		while (s < e) {
			const c = inside.charCodeAt(s);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			s++;
		}
		while (e > s) {
			const c = inside.charCodeAt(e - 1);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			e--;
		}
		if (s < e) {
			const part = inside.slice(s, e);
			if (!TYPE_SPEC_START_RE.test(part)) {
				out = out.length === 0 ? part : out + ', ' + part;
			}
		}
		pos = comma + 1;
	}
	return out;
}

const HOOK_CALL_RE =
	/(?:(?:const|let|var)\s+(\[[^\]]+\]|\{[^}]+\}|[A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*)?(?:React\.)?(use[A-Z][A-Za-z0-9_$]*|use)\s*\(/g;

function stripAsciiWs(s: string): string {
	const len = s.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
			if (i > start) out += s.slice(start, i);
			start = i + 1;
		}
	}
	return start === 0 ? s : start < len ? out + s.slice(start) : out;
}

function extractHookSignatureFromBody(body: string): {
	signature: string;
	customHooks: string[];
} {
	const entries: string[] = [];
	const customHooks = new Set<string>();
	// Match hook calls like: `const [count, setCount] = useState(0)`, `const ref = useRef(null)`, `useEffect(...)`, `useCustom(...)`
	HOOK_CALL_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = HOOK_CALL_RE.exec(body)) !== null) {
		const binding = match[1] ? stripAsciiWs(match[1]) : '';
		const hookName = match[2];
		entries.push(`${hookName}{${binding}}`);
		if (!isBuiltinHook(hookName)) {
			customHooks.add(hookName);
		}
	}
	return {
		signature: joinNewline(entries),
		customHooks: Array.from(customHooks),
	};
}

function instrumentFastRefresh(
	jsCode: string,
	filename: string,
): {
	code: string;
	registeredComponents: string[];
	hookSignatures: Record<string, string>;
} {
	const components: ComponentSignatureInfo[] = [];
	const seen = new Set<string>();

	// Find top-level PascalCase function declarations: `[export [default]] function Foo(...) { ... }`
	const fnDeclRe =
		/(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Z][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/g;
	let match: RegExpExecArray | null;
	while ((match = fnDeclRe.exec(jsCode)) !== null) {
		const name = match[1];
		if (seen.has(name)) continue;
		const bodyStart = match.index + match[0].length - 1;
		const bodyEnd = findMatchingBrace(jsCode, bodyStart);
		if (bodyEnd === -1) continue;
		const body = jsCode.slice(bodyStart + 1, bodyEnd - 1);
		const sig = extractHookSignatureFromBody(body);
		seen.add(name);
		components.push({ name, ...sig });
	}

	// Find top-level PascalCase arrow/function expressions: `[export] const Foo = (...) => { ... }` or `const Foo = function(...) { ... }`
	const constFnRe =
		/(?:^|\n)[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Za-z0-9_$]*)\s*=\s*(?:(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>|(?:async\s+)?function\s*\([^)]*\))\s*\{/g;
	while ((match = constFnRe.exec(jsCode)) !== null) {
		const name = match[1];
		if (seen.has(name)) continue;
		const bodyStart = match.index + match[0].length - 1;
		const bodyEnd = findMatchingBrace(jsCode, bodyStart);
		if (bodyEnd === -1) continue;
		const body = jsCode.slice(bodyStart + 1, bodyEnd - 1);
		const sig = extractHookSignatureFromBody(body);
		seen.add(name);
		components.push({ name, ...sig });
	}

	if (components.length === 0) {
		return { code: jsCode, registeredComponents: [], hookSignatures: {} };
	}

	const footerLines: string[] = [];
	const registeredComponents: string[] = [];
	const hookSignatures: Record<string, string> = {};
	let sigIndex = 0;

	for (const comp of components) {
		const id = `${filename}#${comp.name}`;
		registeredComponents.push(id);
		if (comp.signature.length > 0) {
			hookSignatures[id] = comp.signature;
			const sigVar = `_s${sigIndex++}$`;
			const customHooksArg =
				comp.customHooks.length > 0
					? `, function () { return [${joinCommaSpace(comp.customHooks)}]; }`
					: '';
			footerLines.push(
				`if (typeof $RefreshSig$ === 'function') { var ${sigVar} = $RefreshSig$(); ${sigVar}(${comp.name}, ${JSON.stringify(comp.signature)}, false${customHooksArg}); }`,
			);
		}
		footerLines.push(
			`if (typeof $RefreshReg$ === 'function') { $RefreshReg$(${comp.name}, ${JSON.stringify(id)}); }`,
		);
	}

	return {
		code: `${jsCode}\n${joinNewline(footerLines)}\n`,
		registeredComponents,
		hookSignatures,
	};
}

function joinNewline(arr: readonly string[]): string {
	const len = arr.length;
	if (len === 0) return '';
	if (len === 1) return arr[0];
	let out = arr[0];
	for (let i = 1; i < len; i++) out += '\n' + arr[i];
	return out;
}

function joinCommaSpace(arr: readonly string[]): string {
	const len = arr.length;
	if (len === 0) return '';
	if (len === 1) return arr[0];
	let out = arr[0];
	for (let i = 1; i < len; i++) out += ', ' + arr[i];
	return out;
}

function findMatchingBrace(src: string, openPos: number): number {
	if (src.charCodeAt(openPos) !== 123) return -1;
	let depth = 1;
	let p = openPos + 1;
	const n = src.length;
	while (p < n && depth > 0) {
		const ch = src.charCodeAt(p);
		if (ch === 39 || ch === 34) {
			const q = ch;
			p++;
			while (p < n && src.charCodeAt(p) !== q) {
				if (src.charCodeAt(p) === 92) p++;
				p++;
			}
			p++;
			continue;
		}
		if (ch === 47 && src.charCodeAt(p + 1) === 47) {
			while (p < n && src.charCodeAt(p) !== 10) p++;
			continue;
		}
		if (ch === 47 && src.charCodeAt(p + 1) === 42) {
			const close = src.indexOf('*/', p + 2);
			p = close === -1 ? n : close + 2;
			continue;
		}
		if (ch === 123) depth++;
		else if (ch === 125) depth--;
		p++;
	}
	return depth === 0 ? p : -1;
}

// ---- Public Transformer Entrypoint -------------------------------------------

/**
 * Transforms React TSX/JSX/TypeScript source into standard JavaScript.
 * Supports automatic JSX runtime (`react/jsx-runtime`, `react/jsx-dev-runtime`),
 * classic pragmas (`@jsx`, `@jsxFrag`), TypeScript type stripping, enums,
 * generic components and generic arrow functions, `'use client'`/`'use server'`
 * directives, and optional React Fast Refresh instrumentation.
 */
export function transformReactTsx(
	source: string,
	options: TransformReactTsxOptions | null = {},
): TransformReactTsxResult {
	const opts = options ?? {};
	const filename = opts.filename ?? 'module.tsx';
	const pragmas = scanPragmas(source);
	const directiveScan = scanLeadingDirectives(source);

	let runtime: JsxRuntimeMode = pragmas.runtime ?? opts.runtime ?? 'automatic';
	if (opts.development && runtime === 'automatic') {
		runtime = 'automatic-dev';
	}
	const importSource = pragmas.importSource ?? opts.importSource ?? 'react';
	const pragma = pragmas.pragma ?? opts.pragma ?? 'React.createElement';
	const pragmaFrag = pragmas.pragmaFrag ?? opts.pragmaFrag ?? 'React.Fragment';
	const injectImports = opts.injectImports ?? true;
	const jsxHelper = opts.jsxHelperName ?? '_jsx';
	const jsxsHelper = opts.jsxsHelperName ?? '_jsxs';
	const jsxDevHelper = opts.jsxDevHelperName ?? '_jsxDEV';
	const fragmentHelper = opts.fragmentHelperName ?? '_Fragment';
	const stripTypes = opts.stripTypes ?? true;
	const isTsx = opts.isTsx ?? true;

	const bodySource = source.slice(directiveScan.prologueEnd);
	if (
		!stripTypes &&
		!opts.fastRefresh &&
		(!isTsx || bodySource.indexOf('<') === -1)
	) {
		return {
			code: source,
			runtime,
			pragma,
			pragmaFrag,
			importSource,
			directives: directiveScan.directives,
			isClientModule: directiveScan.directives.includes('use client'),
			isServerModule: directiveScan.directives.includes('use server'),
			usedJsx: false,
			usedJsxs: false,
			usedJsxDev: false,
			usedFragment: false,
			registeredComponents: [],
			hookSignatures: {},
		};
	}
	const transformer = new TsxTransformer(bodySource, {
		filename,
		runtime,
		pragma,
		pragmaFrag,
		jsxHelper,
		jsxsHelper,
		jsxDevHelper,
		fragmentHelper,
		stripTypes,
		isTsx,
	});

	let transformedBody = transformer.transform();
	let registeredComponents: string[] = [];
	let hookSignatures: Record<string, string> = {};

	if (opts.fastRefresh) {
		const instrumented = instrumentFastRefresh(transformedBody, filename);
		transformedBody = instrumented.code;
		registeredComponents = instrumented.registeredComponents;
		hookSignatures = instrumented.hookSignatures;
	}

	// Build automatic JSX runtime import line if enabled and any helper was used.
	let importPrefix = '';
	if (injectImports && runtime !== 'classic') {
		const specifiers: string[] = [];
		if (runtime === 'automatic-dev') {
			if (transformer.usedJsxDev) {
				specifiers.push(`jsxDEV as ${jsxDevHelper}`);
			}
			if (transformer.usedFragment) {
				specifiers.push(`Fragment as ${fragmentHelper}`);
			}
			if (specifiers.length > 0) {
				importPrefix = `import { ${joinCommaSpace(specifiers)} } from ${JSON.stringify(`${importSource}/jsx-dev-runtime`)};\n`;
			}
		} else {
			if (transformer.usedJsx) {
				specifiers.push(`jsx as ${jsxHelper}`);
			}
			if (transformer.usedJsxs) {
				specifiers.push(`jsxs as ${jsxsHelper}`);
			}
			if (transformer.usedFragment) {
				specifiers.push(`Fragment as ${fragmentHelper}`);
			}
			if (specifiers.length > 0) {
				importPrefix = `import { ${joinCommaSpace(specifiers)} } from ${JSON.stringify(`${importSource}/jsx-runtime`)};\n`;
			}
		}
	}

	const code = `${directiveScan.prologueText}${importPrefix}${transformedBody}`;

	return {
		code,
		runtime,
		pragma,
		pragmaFrag,
		importSource,
		directives: directiveScan.directives,
		isClientModule: directiveScan.directives.includes('use client'),
		isServerModule: directiveScan.directives.includes('use server'),
		usedJsx: transformer.usedJsx,
		usedJsxs: transformer.usedJsxs,
		usedJsxDev: transformer.usedJsxDev,
		usedFragment: transformer.usedFragment,
		registeredComponents,
		hookSignatures,
	};
}

// ---- StompRealm & StompVM Rewriter Adapter -----------------------------------

function hasTsxOrTsExtension(spec: string): boolean {
	const len = spec.length;
	let pos = 0;
	for (;;) {
		const q = spec.indexOf('?', pos);
		const end = q === -1 ? len : q;
		if (end >= 3) {
			const c1 = spec.charCodeAt(end - 1) | 32;
			const c2 = spec.charCodeAt(end - 2) | 32;
			const c3 = spec.charCodeAt(end - 3);
			if (c3 === 46 && c2 === 116 && c1 === 115) return true; // .ts
			if (end >= 4 && spec.charCodeAt(end - 4) === 46) {
				const c3l = c3 | 32;
				if (
					c1 === 120 &&
					c2 === 115 &&
					(c3l === 116 || c3l === 106) // .tsx, .jsx
				) {
					return true;
				}
				if (
					c1 === 115 &&
					c2 === 116 &&
					(c3l === 109 || c3l === 99) // .mts, .cts
				) {
					return true;
				}
			}
		}
		if (q === -1) return false;
		pos = q + 1;
	}
}

function shouldTransformForContext(
	sourceText: string,
	context: StompRewriterContext,
	alwaysTransform: boolean,
): boolean {
	if (alwaysTransform) return true;
	const spec = context.specifier ?? '';
	if (hasTsxOrTsExtension(spec)) return true;
	// Heuristic fallback for inline scripts with JSX or TS annotations.
	return /<[A-Za-z>]|:\s*[A-Z][A-Za-z0-9_<>|&[\] ]*[=),;]|^\s*(?:export\s+)?(?:interface|type|enum)\s+/m.test(
		sourceText,
	);
}

/**
 * Creates a `StompRewriter` adapter that transforms TSX/JSX/TS into JavaScript
 * for `StompRealm({ rewriter })` and `StompVM.Script({ rewriter })`.
 */
export function createReactRewriter(
	options: ReactRewriterOptions | null = {},
): StompRewriter {
	const opts = options ?? {};
	const alwaysTransform = opts.alwaysTransform ?? true;
	const chainRewriter = opts.chainRewriter;

	return (
		sourceText: string,
		context: StompRewriterContext,
	): StompRewriterOutput => {
		let code = sourceText;
		if (shouldTransformForContext(sourceText, context, alwaysTransform)) {
			const res = transformReactTsx(sourceText, {
				...opts,
				filename: opts.filename ?? context.specifier ?? 'stomp-react.tsx',
				// Script contexts in StompRealm.evaluate / StompVM.Script cannot run ESM imports.
				injectImports: opts.injectImports ?? context.type === 'module',
			});
			code = res.code;
		}
		if (chainRewriter) {
			const chained = chainRewriter(code, context);
			return typeof chained === 'string' ? { code: chained } : chained;
		}
		return { code };
	};
}

// ---- React Fast Refresh HMR Runtime ------------------------------------------

export interface FastRefreshComponentFamily {
	readonly id: string;
	current: Function;
	previous: Function | null;
	version: number;
}

export interface FastRefreshSignatureRecord {
	readonly key: string;
	readonly forceReset: boolean;
	readonly getCustomHooks?: () => ReadonlyArray<Function | undefined>;
	fullKey: string | null;
}

export interface FastRefreshSignatureComparison {
	readonly preserved: boolean;
	readonly reason:
		'unchanged' | 'signature-changed' | 'force-reset' | 'new-component';
	readonly previousKey: string | null;
	readonly nextKey: string | null;
}

export interface FastRefreshReport {
	readonly version: number;
	readonly updatedFamilies: readonly FastRefreshComponentFamily[];
	readonly preservedFamilies: readonly FastRefreshComponentFamily[];
	readonly remountedFamilies: readonly FastRefreshComponentFamily[];
	readonly staleFamilies: readonly FastRefreshComponentFamily[];
}

export type FastRefreshListener = (report: FastRefreshReport) => void;

export type RefreshSigFn = {
	(): void;
	<T extends Function>(
		type: T,
		key: string,
		forceReset?: boolean,
		getCustomHooks?: () => ReadonlyArray<Function | undefined>,
	): T;
};

export interface FastRefreshRuntime {
	readonly $RefreshReg$: (type: unknown, id: string) => void;
	readonly $RefreshSig$: () => RefreshSigFn;
	register(type: unknown, id: string): void;
	createSignatureFunctionForTransform(): RefreshSigFn;
	setSignature(
		type: Function,
		key: string,
		forceReset?: boolean,
		getCustomHooks?: () => ReadonlyArray<Function | undefined>,
	): Function;
	getFamilyByID(id: string): FastRefreshComponentFamily | undefined;
	getFamilyByType(type: unknown): FastRefreshComponentFamily | undefined;
	resolveFamilyType<T>(type: T): T;
	getSignatureByType(type: Function): FastRefreshSignatureRecord | undefined;
	compareSignatures(
		prevType: Function | null,
		nextType: Function,
	): FastRefreshSignatureComparison;
	performReactRefresh(): FastRefreshReport | null;
	subscribe(listener: FastRefreshListener): () => void;
	getGlobals(): {
		$RefreshReg$: (type: unknown, id: string) => void;
		$RefreshSig$: () => RefreshSigFn;
	};
	injectIntoGlobalObject(target: Record<string, unknown>): void;
	reset(): void;
}

function isLikelyComponentType(type: unknown): type is Function {
	return typeof type === 'function';
}

/**
 * Creates a self-contained React Fast Refresh runtime supporting component
 * family registration (`$RefreshReg$`), hook signature tracking (`$RefreshSig$`),
 * state-preserving hot reload, and automatic full-remount fallback when hook
 * signatures change.
 */
export function createFastRefreshRuntime(): FastRefreshRuntime {
	const familiesByID = new Map<string, FastRefreshComponentFamily>();
	const familiesByType = new WeakMap<Function, FastRefreshComponentFamily>();
	const signaturesByType = new WeakMap<Function, FastRefreshSignatureRecord>();
	const pendingUpdates = new Map<
		string,
		{ family: FastRefreshComponentFamily; nextType: Function }
	>();
	const listeners = new Set<FastRefreshListener>();
	let refreshVersion = 0;

	function computeFullKey(
		type: Function,
		visited = new Set<Function>(),
	): string | null {
		const sig = signaturesByType.get(type);
		if (!sig) return null;
		if (visited.has(type)) return sig.key;
		visited.add(type);
		let full = sig.key;
		if (typeof sig.getCustomHooks === 'function') {
			let hooks: ReadonlyArray<Function | undefined>;
			try {
				hooks = sig.getCustomHooks() ?? [];
			} catch {
				// Treat failing custom hook lookup as a signature change.
				return `${full}\n__custom_hook_error__`;
			}
			for (const hook of hooks) {
				if (typeof hook === 'function') {
					const hookKey = computeFullKey(hook, visited);
					full += `\n(${hook.name || 'anon'}:${hookKey ?? 'none'})`;
				} else {
					full += '\n(missing)';
				}
			}
		}
		sig.fullKey = full;
		return full;
	}

	function register(type: unknown, id: string): void {
		if (!isLikelyComponentType(type)) return;
		const existing = familiesByID.get(id);
		if (!existing) {
			const family: FastRefreshComponentFamily = {
				id,
				current: type,
				previous: null,
				version: 1,
			};
			familiesByID.set(id, family);
			familiesByType.set(type, family);
			return;
		}
		familiesByType.set(type, existing);
		if (existing.current !== type) {
			pendingUpdates.set(id, { family: existing, nextType: type });
		}
	}

	function setSignature(
		type: Function,
		key: string,
		forceReset = false,
		getCustomHooks?: () => ReadonlyArray<Function | undefined>,
	): Function {
		signaturesByType.set(type, {
			key,
			forceReset,
			getCustomHooks,
			fullKey: null,
		});
		return type;
	}

	function createSignatureFunctionForTransform(): RefreshSigFn {
		let savedType: Function | null = null;
		let hasCustomHooks = false;

		const sigFn = ((
			type?: Function,
			key?: string,
			forceReset?: boolean,
			getCustomHooks?: () => ReadonlyArray<Function | undefined>,
		) => {
			if (type === undefined) {
				// Render-time no-op call `_s()`.
				if (savedType !== null && hasCustomHooks) {
					computeFullKey(savedType);
				}
				return undefined;
			}
			savedType = type;
			hasCustomHooks = typeof getCustomHooks === 'function';
			if (typeof key === 'string') {
				setSignature(type, key, Boolean(forceReset), getCustomHooks);
			}
			return type;
		}) as RefreshSigFn;

		return sigFn;
	}

	function compareSignatures(
		prevType: Function | null,
		nextType: Function,
	): FastRefreshSignatureComparison {
		if (!prevType) {
			return {
				preserved: false,
				reason: 'new-component',
				previousKey: null,
				nextKey: computeFullKey(nextType),
			};
		}
		const prevSig = signaturesByType.get(prevType);
		const nextSig = signaturesByType.get(nextType);
		const prevKey = computeFullKey(prevType);
		const nextKey = computeFullKey(nextType);

		if (prevSig?.forceReset || nextSig?.forceReset) {
			return {
				preserved: false,
				reason: 'force-reset',
				previousKey: prevKey,
				nextKey,
			};
		}
		if (prevKey === nextKey) {
			return {
				preserved: true,
				reason: 'unchanged',
				previousKey: prevKey,
				nextKey,
			};
		}
		return {
			preserved: false,
			reason: 'signature-changed',
			previousKey: prevKey,
			nextKey,
		};
	}

	function performReactRefresh(): FastRefreshReport | null {
		if (pendingUpdates.size === 0) return null;

		type PendingUpdate =
			typeof pendingUpdates extends Map<string, infer V> ? V : never;
		const updates = new Array<PendingUpdate>(pendingUpdates.size);
		let updateIdx = 0;
		for (const entry of pendingUpdates.values()) {
			updates[updateIdx++] = entry;
		}
		pendingUpdates.clear();

		refreshVersion++;
		const updatedFamilies: FastRefreshComponentFamily[] = [];
		const preservedFamilies: FastRefreshComponentFamily[] = [];
		const remountedFamilies: FastRefreshComponentFamily[] = [];
		const staleFamilies: FastRefreshComponentFamily[] = [];

		for (const { family, nextType } of updates) {
			const prevType = family.current;
			const cmp = compareSignatures(prevType, nextType);
			family.previous = prevType;
			family.current = nextType;
			family.version++;
			familiesByType.set(nextType, family);

			updatedFamilies.push(family);
			if (cmp.preserved) {
				preservedFamilies.push(family);
			} else {
				remountedFamilies.push(family);
				staleFamilies.push(family);
			}
		}

		const report: FastRefreshReport = {
			version: refreshVersion,
			updatedFamilies,
			preservedFamilies,
			remountedFamilies,
			staleFamilies,
		};

		for (const listener of listeners) {
			listener(report);
		}
		return report;
	}

	const runtime: FastRefreshRuntime = {
		$RefreshReg$: register,
		$RefreshSig$: createSignatureFunctionForTransform,
		register,
		createSignatureFunctionForTransform,
		setSignature,
		getFamilyByID(id: string) {
			return familiesByID.get(id);
		},
		getFamilyByType(type: unknown) {
			return isLikelyComponentType(type) ? familiesByType.get(type) : undefined;
		},
		resolveFamilyType<T>(type: T): T {
			if (!isLikelyComponentType(type)) return type;
			const fam = familiesByType.get(type);
			return (fam ? fam.current : type) as T;
		},
		getSignatureByType(type: Function) {
			return signaturesByType.get(type);
		},
		compareSignatures,
		performReactRefresh,
		subscribe(listener: FastRefreshListener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getGlobals() {
			return {
				$RefreshReg$: register,
				$RefreshSig$: createSignatureFunctionForTransform,
			};
		},
		injectIntoGlobalObject(target: Record<string, unknown>) {
			target.$RefreshReg$ = register;
			target.$RefreshSig$ = createSignatureFunctionForTransform;
		},
		reset() {
			familiesByID.clear();
			pendingUpdates.clear();
			refreshVersion = 0;
		},
	};

	return runtime;
}

// ---- HmrEngine + Fast Refresh Bridge -----------------------------------------

export interface FastRefreshHmrBridgeOptions extends TransformReactTsxOptions {
	/** Extra globals injected into every TSX module loaded through the bridge. */
	globals?: Record<string, unknown>;
}

export interface FastRefreshHmrLoadResult {
	readonly hmr: HmrUpdateResult;
	readonly transform: TransformReactTsxResult;
	readonly refresh: FastRefreshReport | null;
}

export interface FastRefreshHmrBridge {
	readonly hmr: HmrEngine;
	readonly refreshRuntime: FastRefreshRuntime;
	loadTsxModule(
		id: string,
		tsxSource: string,
		options?: HmrLoadOptions,
	): FastRefreshHmrLoadResult;
	updateTsxModule(
		id: string,
		tsxSource: string,
		options?: HmrLoadOptions,
	): FastRefreshHmrLoadResult;
	dispose(): void;
}

/**
 * Connects a `FastRefreshRuntime` directly to Stomp's `HmrEngine` so TSX/JSX
 * modules compile through `transformReactTsx`, register component families via
 * `$RefreshReg$` / `$RefreshSig$`, and automatically run `performReactRefresh()`
 * on every successful hot swap.
 */
export function createFastRefreshHmrBridge(
	hmr: HmrEngine,
	refreshRuntime: FastRefreshRuntime = createFastRefreshRuntime(),
	options: FastRefreshHmrBridgeOptions | null = {},
): FastRefreshHmrBridge {
	const opts = options ?? {};
	const unsubscribe = hmr.onHotSwap(() => {
		refreshRuntime.performReactRefresh();
	});

	function applyModule(
		mode: 'load' | 'update',
		id: string,
		tsxSource: string,
		loadOptions: HmrLoadOptions | null = {},
	): FastRefreshHmrLoadResult {
		const loadOpts = loadOptions ?? {};
		const transform = transformReactTsx(tsxSource, {
			...opts,
			filename: id,
			injectImports: opts.injectImports ?? false,
			fastRefresh: opts.fastRefresh ?? true,
		});
		const mergedGlobals: Record<string, unknown> = opts.globals
			? { ...opts.globals }
			: {};
		if (loadOpts.globals) Object.assign(mergedGlobals, loadOpts.globals);
		Object.assign(mergedGlobals, refreshRuntime.getGlobals());
		let latestReport: FastRefreshReport | null = null;
		const unsubOnce = refreshRuntime.subscribe((report) => {
			latestReport = report;
		});
		try {
			const hmrRes =
				mode === 'load'
					? hmr.loadModule(id, transform.code, {
							...loadOpts,
							globals: mergedGlobals,
						})
					: hmr.updateModule(id, transform.code, {
							...loadOpts,
							globals: mergedGlobals,
						});
			if (hmrRes.ok && !latestReport) {
				latestReport = refreshRuntime.performReactRefresh();
			}
			return {
				hmr: hmrRes,
				transform,
				refresh: latestReport,
			};
		} finally {
			unsubOnce();
		}
	}

	return {
		hmr,
		refreshRuntime,
		loadTsxModule(id, tsxSource, loadOptions) {
			return applyModule('load', id, tsxSource, loadOptions);
		},
		updateTsxModule(id, tsxSource, loadOptions) {
			return applyModule('update', id, tsxSource, loadOptions);
		},
		dispose() {
			unsubscribe();
		},
	};
}

// ---- Lightweight React 19 + VirtualDOM Execution Runtime ---------------------

export const REACT_ELEMENT_TYPE = Symbol.for('react.transitional.element');
export const REACT_FRAGMENT_TYPE = Symbol.for('react.fragment');
export const REACT_SUSPENSE_TYPE = Symbol.for('react.suspense');
export const REACT_CONTEXT_TYPE = Symbol.for('react.context');
export const REACT_LAZY_TYPE = Symbol.for('react.lazy');

export interface ReactElementLike {
	readonly $$typeof: symbol;
	readonly type: unknown;
	readonly key: string | null;
	readonly props: Record<string, unknown>;
}

export interface ReactContextLike<T = unknown> {
	readonly $$typeof: symbol;
	readonly _defaultValue: T;
	_currentValue: T;
	readonly Provider: Function;
}

export interface VirtualDomNodeLike {
	readonly nodeType: number;
	textContent: string | null;
	appendChild(child: VirtualDomNodeLike): VirtualDomNodeLike;
	removeChild(child: VirtualDomNodeLike): VirtualDomNodeLike;
}

export interface VirtualDomElementLike extends VirtualDomNodeLike {
	readonly tagName: string;
	readonly childNodes: readonly VirtualDomNodeLike[];
	setAttribute(name: string, value: string): void;
	removeAttribute(name: string): void;
	addEventListener(type: string, listener: (event: unknown) => void): void;
	readonly outerHTML?: string;
	readonly innerHTML?: string;
}

export interface VirtualDomDocumentLike {
	createElement(tagName: string): VirtualDomElementLike;
	createTextNode(text: string): VirtualDomNodeLike;
}

export interface ReactRootStats {
	readonly renders: number;
	readonly fastRefreshPreserved: number;
	readonly fastRefreshRemounted: number;
}

export interface ReactVirtualDomRoot {
	render(element: unknown): void;
	rerender(): void;
	unmount(): void;
	stats(): ReactRootStats;
}

export interface ReactRuntime {
	readonly Fragment: symbol;
	readonly Suspense: symbol;
	jsx(
		type: unknown,
		props: Record<string, unknown>,
		key?: unknown,
	): ReactElementLike;
	jsxs(
		type: unknown,
		props: Record<string, unknown>,
		key?: unknown,
	): ReactElementLike;
	jsxDEV(
		type: unknown,
		props: Record<string, unknown>,
		key?: unknown,
		isStaticChildren?: boolean,
		source?: unknown,
		self?: unknown,
	): ReactElementLike;
	createElement(
		type: unknown,
		props?: Record<string, unknown> | null,
		...children: unknown[]
	): ReactElementLike;
	isValidElement(value: unknown): value is ReactElementLike;
	createContext<T>(defaultValue: T): ReactContextLike<T>;
	lazy<P extends Record<string, unknown> = Record<string, unknown>>(
		loader: () => Promise<{ default: (props: P) => unknown }>,
	): { $$typeof: symbol; _status: number; _result: unknown };
	useState<S>(
		initial: S | (() => S),
	): [S, (next: S | ((prev: S) => S)) => void];
	useReducer<S, A>(
		reducer: (state: S, action: A) => S,
		initialState: S,
	): [S, (action: A) => void];
	useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
	useMemo<T>(factory: () => T, deps?: readonly unknown[]): T;
	useCallback<T extends Function>(fn: T, deps?: readonly unknown[]): T;
	useRef<T>(initialValue: T): { current: T };
	useContext<T>(context: ReactContextLike<T>): T;
	use<T>(resource: ReactContextLike<T> | PromiseLike<T>): T;
	useTransition(): [boolean, (callback: () => void) => void];
	useActionState<S, P>(
		action: (state: S, payload: P) => S | Promise<S>,
		initialState: S,
	): [S, (payload: P) => void, boolean];
	useOptimistic<S, A>(
		passthrough: S,
		reducer: (state: S, optimisticValue: A) => S,
	): [S, (optimisticValue: A) => void];
	useId(): string;
	createRoot(
		container: VirtualDomElementLike,
		doc: VirtualDomDocumentLike,
	): ReactVirtualDomRoot;
	getRealmGlobals(): Record<string, unknown>;
}

interface ComponentFiber {
	readonly pathKey: string;
	familyId: string | null;
	componentType: Function;
	hooks: unknown[];
	effectCleanups: Map<number, () => void>;
	pendingEffects: Array<{ index: number; effect: () => void | (() => void) }>;
	remountCount: number;
}

interface TrackedPromise<T = unknown> extends PromiseLike<T> {
	__stompStatus?: 'pending' | 'fulfilled' | 'rejected';
	__stompValue?: T;
	__stompReason?: unknown;
}

function areDepsEqual(
	prev: readonly unknown[] | undefined,
	next: readonly unknown[] | undefined,
): boolean {
	if (!prev || !next || prev.length !== next.length) return false;
	for (let i = 0; i < prev.length; i++) {
		if (!Object.is(prev[i], next[i])) return false;
	}
	return true;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		typeof (value as { then?: unknown }).then === 'function'
	);
}

/**
 * Creates a lightweight React 19-compatible runtime with hooks, `use()`,
 * `Suspense`, `lazy()`, Fast Refresh integration, and a VirtualDOM renderer.
 */
export function createReactRuntime(
	refreshRuntime?: FastRefreshRuntime,
): ReactRuntime {
	let activeFiber: ComponentFiber | null = null;
	let activeHookIndex = 0;
	let activeScheduleRerender: (() => void) | null = null;
	let idCounter = 0;

	function assertInComponent(hookName: string): ComponentFiber {
		if (!activeFiber) {
			throw new Error(`${hookName} must be called inside a component render`);
		}
		return activeFiber;
	}

	function jsx(
		type: unknown,
		props: Record<string, unknown>,
		key?: unknown,
	): ReactElementLike {
		return {
			$$typeof: REACT_ELEMENT_TYPE,
			type,
			key: key === undefined || key === null ? null : String(key),
			props: props ?? {},
		};
	}

	function createElement(
		type: unknown,
		props?: Record<string, unknown> | null,
		...children: unknown[]
	): ReactElementLike {
		const nextProps: Record<string, unknown> = {};
		let key: string | null = null;
		if (props) {
			for (const k in props) {
				if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
				if (k === 'key') {
					key =
						props[k] === undefined || props[k] === null
							? null
							: String(props[k]);
				} else if (k === '__proto__') {
					Object.defineProperty(nextProps, k, {
						value: props[k],
						writable: true,
						enumerable: true,
						configurable: true,
					});
				} else {
					nextProps[k] = props[k];
				}
			}
		}
		if (children.length === 1) {
			nextProps.children = children[0];
		} else if (children.length > 1) {
			nextProps.children = children;
		}
		return {
			$$typeof: REACT_ELEMENT_TYPE,
			type,
			key,
			props: nextProps,
		};
	}

	function isValidElement(value: unknown): value is ReactElementLike {
		return (
			typeof value === 'object' &&
			value !== null &&
			(value as { $$typeof?: unknown }).$$typeof === REACT_ELEMENT_TYPE
		);
	}

	function createContext<T>(defaultValue: T): ReactContextLike<T> {
		const ctx: ReactContextLike<T> = {
			$$typeof: REACT_CONTEXT_TYPE,
			_defaultValue: defaultValue,
			_currentValue: defaultValue,
			Provider: function ContextProvider(props: {
				value: T;
				children?: unknown;
			}) {
				return props.children ?? null;
			},
		};
		(ctx.Provider as unknown as { _context: ReactContextLike<T> })._context =
			ctx;
		return ctx;
	}

	function lazy<P extends Record<string, unknown> = Record<string, unknown>>(
		loader: () => Promise<{ default: (props: P) => unknown }>,
	): { $$typeof: symbol; _status: number; _result: unknown } {
		return {
			$$typeof: REACT_LAZY_TYPE,
			_status: -1, // -1: uninitialized, 0: pending, 1: resolved, 2: rejected
			_result: loader,
		};
	}

	function useState<S>(
		initial: S | (() => S),
	): [S, (next: S | ((prev: S) => S)) => void] {
		const fiber = assertInComponent('useState');
		const idx = activeHookIndex++;
		const schedule = activeScheduleRerender;
		if (idx >= fiber.hooks.length) {
			const initVal =
				typeof initial === 'function' ? (initial as () => S)() : initial;
			fiber.hooks.push(initVal);
		}
		const setState = (next: S | ((prev: S) => S)): void => {
			const prev = fiber.hooks[idx] as S;
			const resolved =
				typeof next === 'function' ? (next as (p: S) => S)(prev) : next;
			if (!Object.is(prev, resolved)) {
				fiber.hooks[idx] = resolved;
				schedule?.();
			}
		};
		return [fiber.hooks[idx] as S, setState];
	}

	function useReducer<S, A>(
		reducer: (state: S, action: A) => S,
		initialState: S,
	): [S, (action: A) => void] {
		const [state, setState] = useState<S>(initialState);
		const dispatch = (action: A): void => {
			setState((prev) => reducer(prev, action));
		};
		return [state, dispatch];
	}

	function useEffect(
		effect: () => void | (() => void),
		deps?: readonly unknown[],
	): void {
		const fiber = assertInComponent('useEffect');
		const idx = activeHookIndex++;
		const prevDeps = fiber.hooks[idx] as readonly unknown[] | undefined;
		const shouldRun =
			idx >= fiber.hooks.length || !deps || !areDepsEqual(prevDeps, deps);
		fiber.hooks[idx] = deps;
		if (shouldRun) {
			fiber.pendingEffects.push({ index: idx, effect });
		}
	}

	function useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
		const fiber = assertInComponent('useMemo');
		const idx = activeHookIndex++;
		const existing = fiber.hooks[idx] as
			{ value: T; deps: readonly unknown[] | undefined } | undefined;
		if (existing && deps && areDepsEqual(existing.deps, deps)) {
			return existing.value;
		}
		const value = factory();
		fiber.hooks[idx] = { value, deps };
		return value;
	}

	function useCallback<T extends Function>(
		fn: T,
		deps?: readonly unknown[],
	): T {
		return useMemo(() => fn, deps);
	}

	function useRef<T>(initialValue: T): { current: T } {
		const fiber = assertInComponent('useRef');
		const idx = activeHookIndex++;
		if (idx >= fiber.hooks.length) {
			fiber.hooks.push({ current: initialValue });
		}
		return fiber.hooks[idx] as { current: T };
	}

	function useContext<T>(context: ReactContextLike<T>): T {
		assertInComponent('useContext');
		return context._currentValue;
	}

	function use<T>(resource: ReactContextLike<T> | PromiseLike<T>): T {
		assertInComponent('use');
		if (
			typeof resource === 'object' &&
			resource !== null &&
			(resource as { $$typeof?: unknown }).$$typeof === REACT_CONTEXT_TYPE
		) {
			return (resource as ReactContextLike<T>)._currentValue;
		}
		if (isThenable(resource)) {
			const tracked = resource as TrackedPromise<T>;
			if (tracked.__stompStatus === 'fulfilled') {
				return tracked.__stompValue as T;
			}
			if (tracked.__stompStatus === 'rejected') {
				throw tracked.__stompReason;
			}
			if (!tracked.__stompStatus) {
				tracked.__stompStatus = 'pending';
				tracked.then(
					(val) => {
						tracked.__stompStatus = 'fulfilled';
						tracked.__stompValue = val;
					},
					(err) => {
						tracked.__stompStatus = 'rejected';
						tracked.__stompReason = err;
					},
				);
			}
			throw tracked;
		}
		throw new TypeError('use() requires a Context or Promise/thenable');
	}

	function useTransition(): [boolean, (callback: () => void) => void] {
		const [isPending, setPending] = useState(false);
		const startTransition = (callback: () => void): void => {
			setPending(true);
			try {
				callback();
			} finally {
				setPending(false);
			}
		};
		return [isPending, startTransition];
	}

	function useActionState<S, P>(
		action: (state: S, payload: P) => S | Promise<S>,
		initialState: S,
	): [S, (payload: P) => void, boolean] {
		const [state, setState] = useState<S>(initialState);
		const [isPending, setPending] = useState(false);
		const dispatch = (payload: P): void => {
			const res = action(state, payload);
			if (isThenable(res)) {
				setPending(true);
				res.then(
					(next) => {
						setState(next);
						setPending(false);
					},
					() => {
						setPending(false);
					},
				);
			} else {
				setState(res);
			}
		};
		return [state, dispatch, isPending];
	}

	function useOptimistic<S, A>(
		passthrough: S,
		reducer: (state: S, optimisticValue: A) => S,
	): [S, (optimisticValue: A) => void] {
		const [override, setOverride] = useState<{ active: boolean; value: S }>({
			active: false,
			value: passthrough,
		});
		const current = override.active ? override.value : passthrough;
		const addOptimistic = (optimisticValue: A): void => {
			setOverride({ active: true, value: reducer(current, optimisticValue) });
		};
		return [current, addOptimistic];
	}

	function useId(): string {
		const ref = useRef<string | null>(null);
		if (ref.current === null) {
			ref.current = `:r${idCounter++}:`;
		}
		return ref.current;
	}

	function createRoot(
		container: VirtualDomElementLike,
		doc: VirtualDomDocumentLike,
	): ReactVirtualDomRoot {
		const fibers = new Map<string, ComponentFiber>();
		const attachedPromises = new WeakSet<object>();
		let currentElement: unknown = null;
		let renderCount = 0;
		let fastRefreshPreserved = 0;
		let fastRefreshRemounted = 0;
		let disposed = false;

		function cleanupFiberEffects(fiber: ComponentFiber): void {
			for (const cleanup of fiber.effectCleanups.values()) {
				try {
					cleanup();
				} catch {
					// Ignore cleanup errors during unmount/remount.
				}
			}
			fiber.effectCleanups.clear();
		}

		function flushPendingEffects(): void {
			for (const fiber of fibers.values()) {
				if (fiber.pendingEffects.length === 0) continue;
				const queued = fiber.pendingEffects.splice(
					0,
					fiber.pendingEffects.length,
				);
				for (const item of queued) {
					const prevCleanup = fiber.effectCleanups.get(item.index);
					if (prevCleanup) {
						try {
							prevCleanup();
						} catch {
							// Ignore prior effect cleanup errors.
						}
						fiber.effectCleanups.delete(item.index);
					}
					const nextCleanup = item.effect();
					if (typeof nextCleanup === 'function') {
						fiber.effectCleanups.set(item.index, nextCleanup);
					}
				}
			}
		}

		function clearContainer(): void {
			while (container.childNodes.length > 0) {
				container.removeChild(container.childNodes[0]);
			}
		}

		function applyPropsToElement(
			el: VirtualDomElementLike,
			props: Record<string, unknown>,
		): void {
			for (const key in props) {
				if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
				if (key === 'children' || key === 'key' || key === 'ref') continue;
				const val = props[key];
				if (val === undefined || val === null || val === false) continue;

				if (key === 'className') {
					el.setAttribute('class', String(val));
					continue;
				}
				if (key === 'htmlFor') {
					el.setAttribute('for', String(val));
					continue;
				}
				if (key === 'style' && typeof val === 'object') {
					const styleRec = val as Record<string, unknown>;
					let cssText = '';
					for (const k in styleRec) {
						if (!Object.prototype.hasOwnProperty.call(styleRec, k)) continue;
						const v = styleRec[k];
						let kebab = '';
						let start = 0;
						for (let ki = 0; ki < k.length; ki++) {
							const c = k.charCodeAt(ki);
							if (c >= 65 && c <= 90) {
								kebab += k.slice(start, ki) + '-' + String.fromCharCode(c + 32);
								start = ki + 1;
							}
						}
						kebab = start === 0 ? k : kebab + k.slice(start);
						const decl = `${kebab}: ${typeof v === 'string' ? v : String(v)}`;
						cssText = cssText ? `${cssText}; ${decl}` : decl;
					}
					el.setAttribute('style', cssText);
					continue;
				}
				if (
					key.startsWith('on') &&
					key.length > 2 &&
					typeof val === 'function'
				) {
					let eventName = EVENT_NAME_CACHE.get(key);
					if (eventName === undefined) {
						eventName = key.slice(2).toLowerCase();
						if (EVENT_NAME_CACHE.size < EVENT_NAME_CACHE_LIMIT) {
							EVENT_NAME_CACHE.set(key, eventName);
						}
					}
					el.addEventListener(eventName, val as (ev: unknown) => void);
					continue;
				}
				if (val === true) {
					el.setAttribute(key, '');
					continue;
				}
				el.setAttribute(key, String(val));
			}
		}

		function mountNode(
			node: unknown,
			parent: VirtualDomElementLike,
			pathKey: string,
		): void {
			if (node === null || node === undefined || typeof node === 'boolean') {
				return;
			}
			if (typeof node === 'string' || typeof node === 'number') {
				parent.appendChild(doc.createTextNode(String(node)));
				return;
			}
			if (Array.isArray(node)) {
				for (let i = 0; i < node.length; i++) {
					const item = node[i];
					const itemKey =
						isValidElement(item) && item.key !== null ? item.key : String(i);
					mountNode(item, parent, `${pathKey}.${itemKey}`);
				}
				return;
			}
			if (!isValidElement(node)) {
				parent.appendChild(doc.createTextNode(String(node)));
				return;
			}

			const { type, props } = node;

			// Fragment
			if (type === REACT_FRAGMENT_TYPE) {
				mountNode(props.children, parent, `${pathKey}:frag`);
				return;
			}

			// Suspense boundary
			if (type === REACT_SUSPENSE_TYPE) {
				const tempHost = doc.createElement('div');
				try {
					mountNode(props.children, tempHost, `${pathKey}:suspense`);
					while (tempHost.childNodes.length > 0) {
						const child = tempHost.childNodes[0];
						tempHost.removeChild(child);
						parent.appendChild(child);
					}
				} catch (thrown) {
					if (isThenable(thrown)) {
						if (!attachedPromises.has(thrown as object)) {
							attachedPromises.add(thrown as object);
							thrown.then(
								() => {
									if (!disposed) rerender();
								},
								() => {
									if (!disposed) rerender();
								},
							);
						}
						mountNode(props.fallback ?? null, parent, `${pathKey}:fallback`);
						return;
					}
					throw thrown;
				}
				return;
			}

			// Lazy component
			if (
				typeof type === 'object' &&
				type !== null &&
				(type as { $$typeof?: unknown }).$$typeof === REACT_LAZY_TYPE
			) {
				const lazyObj = type as {
					_status: number;
					_result: unknown;
				};
				if (lazyObj._status === -1) {
					const loader = lazyObj._result as () => Promise<{
						default: Function;
					}>;
					const promise = loader().then(
						(mod) => {
							lazyObj._status = 1;
							lazyObj._result = mod.default;
						},
						(err) => {
							lazyObj._status = 2;
							lazyObj._result = err;
						},
					);
					lazyObj._status = 0;
					lazyObj._result = promise;
					throw promise;
				}
				if (lazyObj._status === 0) {
					throw lazyObj._result;
				}
				if (lazyObj._status === 2) {
					throw lazyObj._result;
				}
				const resolvedComp = lazyObj._result as Function;
				mountNode(
					jsx(resolvedComp, props, node.key),
					parent,
					`${pathKey}:lazy`,
				);
				return;
			}

			// Intrinsic HTML/SVG/MathML element
			if (typeof type === 'string') {
				const el = doc.createElement(type);
				applyPropsToElement(el, props);
				if (props.children !== undefined) {
					mountNode(props.children, el, `${pathKey}/${type}`);
				}
				parent.appendChild(el);
				return;
			}

			// Context Provider
			if (
				typeof type === 'function' &&
				(type as unknown as { _context?: ReactContextLike })._context
			) {
				const ctx = (type as unknown as { _context: ReactContextLike })
					._context;
				const prevValue = ctx._currentValue;
				ctx._currentValue = props.value;
				try {
					mountNode(props.children, parent, `${pathKey}:ctx`);
				} finally {
					ctx._currentValue = prevValue;
				}
				return;
			}

			// Function component (with Fast Refresh family resolution)
			if (typeof type === 'function') {
				const family = refreshRuntime?.getFamilyByType(type) ?? null;
				const resolvedFn = family ? family.current : type;
				const fiberKey = `${pathKey}:${family ? family.id : resolvedFn.name || 'anon'}`;

				let fiber = fibers.get(fiberKey);
				if (!fiber) {
					fiber = {
						pathKey: fiberKey,
						familyId: family ? family.id : null,
						componentType: resolvedFn,
						hooks: [],
						effectCleanups: new Map(),
						pendingEffects: [],
						remountCount: 0,
					};
					fibers.set(fiberKey, fiber);
				} else {
					fiber.componentType = resolvedFn;
				}

				const prevFiber = activeFiber;
				const prevHookIndex = activeHookIndex;
				const prevSchedule = activeScheduleRerender;
				activeFiber = fiber;
				activeHookIndex = 0;
				activeScheduleRerender = rerender;
				let rendered: unknown;
				try {
					rendered = (resolvedFn as (p: Record<string, unknown>) => unknown)(
						props,
					);
				} finally {
					activeFiber = prevFiber;
					activeHookIndex = prevHookIndex;
					activeScheduleRerender = prevSchedule;
				}
				mountNode(rendered, parent, `${fiberKey}>`);
			}
		}

		function rerender(): void {
			if (disposed || currentElement === null) return;
			renderCount++;
			clearContainer();
			mountNode(currentElement, container, 'root');
			flushPendingEffects();
		}

		const unsubRefresh = refreshRuntime?.subscribe((report) => {
			if (disposed) return;
			const remountIds = new Set(report.remountedFamilies.map((f) => f.id));
			const preservedIds = new Set(report.preservedFamilies.map((f) => f.id));
			let touched = false;

			for (const fiber of fibers.values()) {
				if (!fiber.familyId) continue;
				if (remountIds.has(fiber.familyId)) {
					cleanupFiberEffects(fiber);
					fiber.hooks = [];
					fiber.pendingEffects = [];
					fiber.remountCount++;
					fastRefreshRemounted++;
					touched = true;
				} else if (preservedIds.has(fiber.familyId)) {
					fastRefreshPreserved++;
					touched = true;
				}
			}
			if (touched) {
				rerender();
			}
		});

		return {
			render(element: unknown) {
				currentElement = element;
				rerender();
			},
			rerender,
			unmount() {
				if (disposed) return;
				disposed = true;
				unsubRefresh?.();
				for (const fiber of fibers.values()) {
					cleanupFiberEffects(fiber);
				}
				fibers.clear();
				clearContainer();
			},
			stats() {
				return {
					renders: renderCount,
					fastRefreshPreserved,
					fastRefreshRemounted,
				};
			},
		};
	}

	const reactObj: ReactRuntime = {
		Fragment: REACT_FRAGMENT_TYPE,
		Suspense: REACT_SUSPENSE_TYPE,
		jsx,
		jsxs: jsx,
		jsxDEV: jsx,
		createElement,
		isValidElement,
		createContext,
		lazy,
		useState,
		useReducer,
		useEffect,
		useMemo,
		useCallback,
		useRef,
		useContext,
		use,
		useTransition,
		useActionState,
		useOptimistic,
		useId,
		createRoot,
		getRealmGlobals() {
			const out: Record<string, unknown> = {
				React: reactObj,
				_jsx: jsx,
				_jsxs: jsx,
				_jsxDEV: jsx,
				_Fragment: REACT_FRAGMENT_TYPE,
				Fragment: REACT_FRAGMENT_TYPE,
				Suspense: REACT_SUSPENSE_TYPE,
				createElement,
				createContext,
				lazy,
				useState,
				useReducer,
				useEffect,
				useMemo,
				useCallback,
				useRef,
				useContext,
				use,
				useTransition,
				useActionState,
				useOptimistic,
				useId,
			};
			if (refreshRuntime) Object.assign(out, refreshRuntime.getGlobals());
			return out;
		},
	};

	return reactObj;
}
