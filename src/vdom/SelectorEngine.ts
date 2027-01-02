// Fast CSS selector parser, specificity calculator, and matcher for VirtualDOM
// and ScopedCSS. Keeps no global DOM references and allocates nothing on import.

const NTH_OF_RE = /^(.+?)\s+of\s+([\s\S]+)$/i;

export interface SelectorElement {
	readonly nodeType: number;
	readonly localName: string;
	readonly tagName: string;
	readonly id: string;
	readonly parentNode: { readonly nodeType: number } | null;
	readonly parentElement: SelectorElement | null;
	readonly previousElementSibling: SelectorElement | null;
	readonly nextElementSibling: SelectorElement | null;
	readonly childNodes: readonly {
		readonly nodeType: number;
		readonly data?: string;
	}[];
	readonly _childNodes?: readonly {
		readonly nodeType: number;
		readonly data?: string;
	}[];
	hasAttribute(name: string): boolean;
	getAttribute(name: string): string | null;
	hasClass(token: string): boolean;
}

export type AttrOperator = '=' | '~=' | '|=' | '^=' | '$=' | '*=';

export interface AttrSelector {
	name: string;
	rawName?: string;
	operator: AttrOperator | null;
	value: string | null;
	caseInsensitive: boolean;
	caseSensitive?: boolean;
	htmlAsciiCI?: boolean;
	matchValue?: string;
	dashPrefix?: string;
	hasWhitespace?: boolean;
}

export interface NthExpr {
	a: number;
	b: number;
}

export type PseudoSelector =
	| { kind: 'first-child' }
	| { kind: 'last-child' }
	| { kind: 'only-child' }
	| { kind: 'first-of-type' }
	| { kind: 'last-of-type' }
	| { kind: 'only-of-type' }
	| { kind: 'empty' }
	| { kind: 'root' }
	| { kind: 'disabled' }
	| { kind: 'enabled' }
	| { kind: 'checked' }
	| { kind: 'indeterminate' }
	| { kind: 'read-only' }
	| { kind: 'read-write' }
	| { kind: 'required' }
	| { kind: 'optional' }
	| { kind: 'valid' }
	| { kind: 'invalid' }
	| { kind: 'in-range' }
	| { kind: 'out-of-range' }
	| { kind: 'default' }
	| { kind: 'defined' }
	| { kind: 'link' }
	| { kind: 'any-link' }
	| { kind: 'placeholder-shown' }
	| { kind: 'scope' }
	| { kind: 'popover-open' }
	| { kind: 'modal' }
	| { kind: 'open' }
	| { kind: 'focus' }
	| { kind: 'focus-visible' }
	| { kind: 'focus-within' }
	| { kind: 'target' }
	| { kind: 'nth-child'; expr: NthExpr; of?: ComplexSelector[] }
	| { kind: 'nth-last-child'; expr: NthExpr; of?: ComplexSelector[] }
	| { kind: 'nth-of-type'; expr: NthExpr }
	| { kind: 'nth-last-of-type'; expr: NthExpr }
	| { kind: 'not'; selectors: ComplexSelector[] }
	| { kind: 'is'; selectors: ComplexSelector[] }
	| { kind: 'where'; selectors: ComplexSelector[] }
	| { kind: 'has'; selectors: ComplexSelector[] }
	| { kind: 'lang'; tags: string[] }
	| { kind: 'dir'; value: string }
	| { kind: 'unknown'; name: string };

export interface CompoundSelector {
	universal: boolean;
	tag: string | null;
	rawTag?: string | null;
	ids: string[];
	classes: string[];
	attrs: AttrSelector[];
	pseudos: PseudoSelector[];
}

export type Combinator = ' ' | '>' | '+' | '~';

export interface ComplexSelector {
	// Stored right-to-left for fast matching: compounds[0] is the subject.
	// combinators[i] connects compounds[i + 1] (left) to compounds[i] (right).
	compounds: CompoundSelector[];
	combinators: Combinator[];
}

export type Specificity = [number, number, number];

function fastAttrName(name: string): string {
	switch (name) {
		case 'type':
		case 'href':
		case 'src':
		case 'id':
		case 'class':
		case 'name':
		case 'value':
		case 'role':
		case 'style':
		case 'title':
		case 'alt':
		case 'for':
		case 'rel':
		case 'target':
		case 'disabled':
		case 'checked':
		case 'selected':
		case 'hidden':
		case 'readonly':
		case 'required':
		case 'placeholder':
		case 'aria-label':
		case 'aria-hidden':
		case 'aria-expanded':
		case 'aria-selected':
		case 'aria-disabled':
		case 'aria-checked':
		case 'aria-controls':
		case 'tabindex':
		case 'data-testid':
			return name;
		default:
			return name.toLowerCase();
	}
}

function fastPseudoName(name: string): string {
	switch (name) {
		case 'hover':
		case 'focus':
		case 'active':
		case 'visited':
		case 'link':
		case 'checked':
		case 'disabled':
		case 'enabled':
		case 'required':
		case 'optional':
		case 'valid':
		case 'invalid':
		case 'empty':
		case 'root':
		case 'first-child':
		case 'last-child':
		case 'only-child':
		case 'first-of-type':
		case 'last-of-type':
		case 'only-of-type':
		case 'nth-child':
		case 'nth-last-child':
		case 'nth-of-type':
		case 'nth-last-of-type':
		case 'not':
		case 'is':
		case 'where':
		case 'has':
		case 'focus-visible':
		case 'focus-within':
		case 'placeholder-shown':
		case 'indeterminate':
		case 'in-range':
		case 'out-of-range':
		case 'read-only':
		case 'read-write':
		case 'before':
		case 'after':
		case 'placeholder':
		case 'selection':
		case 'marker':
		case 'backdrop':
			return name;
		default:
			return name.toLowerCase();
	}
}

const MAX_CACHE_SIZE = 2048;
let selectorCache: Map<string, ComplexSelector[]> | null = null;

const NTH_FALLBACK_RE = /^([+-]?\d*)n(?:[ \t\r\n\f]*([+-])[ \t\r\n\f]*(\d+))?$/;
const NTH_INT_RE = /^[+-]?\d+$/;
const HAS_WS_RE = /[\t\n\f\r ]/;

function isIdentStartCode(code: number): boolean {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 45 ||
		code >= 128
	);
}

function isIdentCharCode(code: number): boolean {
	return isIdentStartCode(code) || (code >= 48 && code <= 57);
}

function isWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

const MAX_SELECTOR_NESTING_DEPTH = 32;

const STANDARD_NON_FUNC_PSEUDOS = new Set([
	'active',
	'autofill',
	'blank',
	'buffering',
	'current',
	'fullscreen',
	'future',
	'host',
	'hover',
	'indeterminate',
	'invalid',
	'left',
	'local-link',
	'muted',
	'past',
	'paused',
	'picture-in-picture',
	'placeholder-shown',
	'playing',
	'read-only',
	'read-write',
	'right',
	'seeking',
	'stalled',
	'target-within',
	'user-invalid',
	'user-valid',
	'valid',
	'visited',
	'volume-locked',
	// Legacy single-colon pseudo-elements valid in CSS Selectors Level 3/4.
	'before',
	'after',
	'first-line',
	'first-letter',
]);

function isStandardFuncPseudo(name: string): boolean {
	return (
		name === 'active-view-transition-type' ||
		name === 'dir' ||
		name === 'host' ||
		name === 'host-context' ||
		name === 'lang' ||
		name === 'part' ||
		name === 'slotted' ||
		name === 'state'
	);
}

function isVendorPseudo(name: string): boolean {
	if (name.charCodeAt(0) !== 45) return false;
	return (
		name.startsWith('-webkit-') ||
		name.startsWith('-moz-') ||
		name.startsWith('-ms-') ||
		name.startsWith('-o-')
	);
}

class SelectorParser {
	private pos = 0;
	private readonly len: number;

	constructor(
		private readonly input: string,
		private readonly depth = 0,
		private readonly allowRelative = false,
	) {
		this.len = input.length;
	}

	private peek(offset = 0): string {
		return this.pos + offset < this.len ? this.input[this.pos + offset] : '';
	}

	private peekCode(offset = 0): number {
		return this.pos + offset < this.len
			? this.input.charCodeAt(this.pos + offset)
			: 0;
	}

	private skipWs(): boolean {
		const start = this.pos;
		while (
			this.pos < this.len &&
			isWhitespaceCode(this.input.charCodeAt(this.pos))
		) {
			this.pos++;
		}
		return this.pos > start;
	}

	private readEscape(): string {
		// Caller already consumed '\' and verified this.pos < this.len.
		const first = this.input.charCodeAt(this.pos);
		const firstHex =
			first >= 48 && first <= 57
				? first - 48
				: first >= 65 && first <= 70
					? first - 55
					: first >= 97 && first <= 102
						? first - 87
						: -1;
		if (firstHex < 0) {
			return this.input[this.pos++];
		}
		let cp = firstHex;
		this.pos++;
		let count = 1;
		while (this.pos < this.len && count < 6) {
			const c = this.input.charCodeAt(this.pos);
			const h =
				c >= 48 && c <= 57
					? c - 48
					: c >= 65 && c <= 70
						? c - 55
						: c >= 97 && c <= 102
							? c - 87
							: -1;
			if (h < 0) break;
			cp = cp * 16 + h;
			this.pos++;
			count++;
		}
		if (this.pos < this.len) {
			const ws = this.input.charCodeAt(this.pos);
			if (ws === 32 || ws === 9 || ws === 10 || ws === 12 || ws === 13) {
				this.pos +=
					ws === 13 &&
					this.pos + 1 < this.len &&
					this.input.charCodeAt(this.pos + 1) === 10
						? 2
						: 1;
			}
		}
		if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff) || cp > 0x10ffff) {
			return '\ufffd';
		}
		return String.fromCodePoint(cp);
	}

	private readIdent(): string {
		const start = this.pos;
		while (this.pos < this.len) {
			const code = this.input.charCodeAt(this.pos);
			if (isIdentCharCode(code)) {
				this.pos++;
			} else if (code === 92 && this.pos + 1 < this.len) {
				let out = this.input.slice(start, this.pos);
				while (this.pos < this.len) {
					const c = this.input.charCodeAt(this.pos);
					if (c === 92 && this.pos + 1 < this.len) {
						this.pos++;
						out += this.readEscape();
					} else if (isIdentCharCode(c)) {
						out += this.input[this.pos++];
					} else {
						break;
					}
				}
				return out;
			} else {
				break;
			}
		}
		return this.input.slice(start, this.pos);
	}

	private readString(quote: string): string {
		this.pos++; // consume opening quote
		const start = this.pos;
		const bs = this.input.indexOf('\\', start);
		const endQ = this.input.indexOf(quote, start);
		if (endQ >= 0 && (bs < 0 || bs > endQ)) {
			this.pos = endQ + 1;
			return this.input.slice(start, endQ);
		}
		if (bs < 0 && endQ < 0) {
			throw new SyntaxError(`Unterminated string in selector: ${this.input}`);
		}
		let out = '';
		while (this.pos < this.len) {
			const ch = this.input[this.pos++];
			if (ch === quote) return out;
			if (ch === '\\' && this.pos < this.len) {
				out += this.readEscape();
			} else {
				out += ch;
			}
		}
		throw new SyntaxError(`Unterminated string in selector: ${this.input}`);
	}

	private readBalancedParens(): string {
		if (this.peek() !== '(') {
			throw new SyntaxError(`Expected '(' in selector: ${this.input}`);
		}
		this.pos++;
		const start = this.pos;
		let depth = 1;
		let quote = '';
		while (this.pos < this.len && depth > 0) {
			const ch = this.input[this.pos++];
			if (quote) {
				if (ch === '\\') {
					this.pos++;
				} else if (ch === quote) {
					quote = '';
				}
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
			} else if (ch === '(') {
				depth++;
			} else if (ch === ')') {
				depth--;
			}
		}
		if (depth !== 0) {
			throw new SyntaxError(`Unclosed '(' in selector: ${this.input}`);
		}
		return this.input.slice(start, this.pos - 1);
	}

	private readAttr(): AttrSelector {
		this.pos++; // consume '['
		this.skipWs();
		const rawName = this.readIdent();
		const name = fastAttrName(rawName);
		if (!name) {
			throw new SyntaxError(
				`Expected attribute name in selector: ${this.input}`,
			);
		}
		this.skipWs();

		if (this.peek() === ']') {
			this.pos++;
			return {
				name,
				rawName,
				operator: null,
				value: null,
				caseInsensitive: false,
				matchValue: '',
				dashPrefix: '',
				hasWhitespace: false,
			};
		}

		let operator: AttrOperator;
		const ch = this.peek();
		if (ch === '=') {
			operator = '=';
			this.pos++;
		} else if (
			(ch === '~' || ch === '|' || ch === '^' || ch === '$' || ch === '*') &&
			this.peek(1) === '='
		) {
			operator = `${ch}=` as AttrOperator;
			this.pos += 2;
		} else {
			throw new SyntaxError(
				`Invalid attribute operator in selector: ${this.input}`,
			);
		}

		this.skipWs();
		let value: string;
		const valCh = this.peek();
		if (valCh === '"' || valCh === "'") {
			value = this.readString(valCh);
		} else {
			let raw = '';
			while (
				this.pos < this.len &&
				!isWhitespaceCode(this.input.charCodeAt(this.pos)) &&
				this.input.charCodeAt(this.pos) !== 93
			) {
				if (this.input[this.pos] === '\\' && this.pos + 1 < this.len) {
					this.pos++;
					raw += this.input[this.pos++];
				} else {
					raw += this.input[this.pos++];
				}
			}
			if (!raw) {
				throw new SyntaxError(
					`Expected attribute value in selector: ${this.input}`,
				);
			}
			value = raw;
		}

		this.skipWs();
		let caseInsensitive = false;
		let caseSensitive = false;
		const flag = this.peek();
		if (flag === 'i' || flag === 'I') {
			caseInsensitive = true;
			this.pos++;
			this.skipWs();
		} else if (flag === 's' || flag === 'S') {
			caseSensitive = true;
			this.pos++;
			this.skipWs();
		}

		if (this.peek() !== ']') {
			throw new SyntaxError(`Expected ']' in selector: ${this.input}`);
		}
		this.pos++;
		const htmlAsciiCI =
			!caseInsensitive && !caseSensitive && HTML_ASCII_CI_ATTRS.has(name);
		const matchValue = caseInsensitive
			? value.toLowerCase()
			: htmlAsciiCI
				? asciiLowerAttrValue(value)
				: value;
		return {
			name,
			rawName,
			operator,
			value,
			caseInsensitive,
			caseSensitive,
			htmlAsciiCI,
			matchValue,
			dashPrefix: operator === '|=' ? `${matchValue}-` : '',
			hasWhitespace: operator === '~=' ? HAS_WS_RE.test(matchValue) : false,
		};
	}

	private readPseudo(): PseudoSelector {
		this.pos++; // consume ':'
		if (this.peek() === ':') {
			// Pseudo-elements (::before, ::after, etc.) do not match DOM elements directly.
			this.pos++;
			const name = fastPseudoName(this.readIdent());
			if (!name) {
				throw new SyntaxError(
					`Expected pseudo-element name in selector: ${this.input}`,
				);
			}
			if (this.peek() === '(') this.readBalancedParens();
			return { kind: 'unknown', name: `::${name}` };
		}
		const name = fastPseudoName(this.readIdent());
		if (!name) {
			throw new SyntaxError(
				`Expected pseudo-class name in selector: ${this.input}`,
			);
		}
		if (this.peek() === '(') {
			const arg = this.readBalancedParens().trim();
			if (name === 'nth-child' || name === 'nth-last-child') {
				const ofMatch = arg.length >= 6 ? NTH_OF_RE.exec(arg) : null;
				if (ofMatch) {
					if (this.depth >= MAX_SELECTOR_NESTING_DEPTH) {
						throw new SyntaxError('Selector nesting depth exceeded');
					}
					return {
						kind: name,
						expr: parseNthExpr(ofMatch[1].trim()),
						of: parseSelectorListInternal(
							ofMatch[2].trim(),
							this.depth + 1,
							false,
						),
					};
				}
				return { kind: name, expr: parseNthExpr(arg) };
			}
			if (name === 'nth-of-type') {
				return { kind: 'nth-of-type', expr: parseNthExpr(arg) };
			}
			if (name === 'nth-last-of-type') {
				return { kind: 'nth-last-of-type', expr: parseNthExpr(arg) };
			}
			if (
				name === 'not' ||
				name === 'is' ||
				name === 'where' ||
				name === 'has'
			) {
				if (this.depth >= MAX_SELECTOR_NESTING_DEPTH) {
					throw new SyntaxError('Selector nesting depth exceeded');
				}
				if (name === 'has') {
					return {
						kind: 'has',
						selectors: parseSelectorListInternal(arg, this.depth + 1, true),
					};
				}
				if (name === 'is' || name === 'where') {
					return {
						kind: name,
						selectors: parseForgivingSelectorList(arg, this.depth + 1),
					};
				}
				return {
					kind: name,
					selectors: parseSelectorListInternal(arg, this.depth + 1),
				};
			}
			if (name === 'lang') {
				if (arg.indexOf(',') === -1) {
					let t = arg.trim();
					if (t.length >= 2) {
						const c0 = t.charCodeAt(0);
						if ((c0 === 34 || c0 === 39) && t.charCodeAt(t.length - 1) === c0) {
							t = t.slice(1, -1).trim();
						}
					}
					return {
						kind: 'lang',
						tags:
							t.length > 0
								? [
										t === 'en' ||
										t === 'en-us' ||
										t === 'en-gb' ||
										t === 'fr' ||
										t === 'de' ||
										t === 'es' ||
										t === 'ja' ||
										t === 'zh'
											? t
											: t.toLowerCase(),
									]
								: [],
					};
				}
				const tags: string[] = [];
				const argLen = arg.length;
				let pos = 0;
				while (pos <= argLen) {
					const comma = arg.indexOf(',', pos);
					let end = comma === -1 ? argLen : comma;
					let start = pos;
					while (start < end && arg.charCodeAt(start) <= 32) start++;
					while (end > start && arg.charCodeAt(end - 1) <= 32) end--;
					if (end - start >= 2) {
						const c0 = arg.charCodeAt(start);
						if ((c0 === 34 || c0 === 39) && arg.charCodeAt(end - 1) === c0) {
							start++;
							end--;
							while (start < end && arg.charCodeAt(start) <= 32) start++;
							while (end > start && arg.charCodeAt(end - 1) <= 32) end--;
						}
					}
					if (start < end) {
						const t = arg.slice(start, end);
						tags.push(
							t === 'en' ||
								t === 'en-us' ||
								t === 'en-gb' ||
								t === 'fr' ||
								t === 'de' ||
								t === 'es' ||
								t === 'ja' ||
								t === 'zh'
								? t
								: t.toLowerCase(),
						);
					}
					if (comma === -1) break;
					pos = comma + 1;
				}
				return { kind: 'lang', tags };
			}
			if (name === 'dir') {
				return {
					kind: 'dir',
					value:
						arg === 'ltr' || arg === 'rtl' ? arg : arg.trim().toLowerCase(),
				};
			}
			if (isStandardFuncPseudo(name) || isVendorPseudo(name)) {
				return { kind: 'unknown', name };
			}
			throw new SyntaxError(
				`Unsupported pseudo-class ':${name}()' in selector: ${this.input}`,
			);
		}

		switch (name) {
			case 'first-child':
			case 'last-child':
			case 'only-child':
			case 'first-of-type':
			case 'last-of-type':
			case 'only-of-type':
			case 'empty':
			case 'root':
			case 'disabled':
			case 'enabled':
			case 'checked':
			case 'indeterminate':
			case 'read-only':
			case 'read-write':
			case 'required':
			case 'optional':
			case 'valid':
			case 'invalid':
			case 'in-range':
			case 'out-of-range':
			case 'default':
			case 'defined':
			case 'link':
			case 'any-link':
			case 'placeholder-shown':
			case 'scope':
			case 'popover-open':
			case 'modal':
			case 'open':
			case 'focus':
			case 'focus-visible':
			case 'focus-within':
			case 'target':
				return { kind: name } as PseudoSelector;
			default:
				if (STANDARD_NON_FUNC_PSEUDOS.has(name) || isVendorPseudo(name)) {
					return { kind: 'unknown', name };
				}
				throw new SyntaxError(
					`Unsupported pseudo-class ':${name}' in selector: ${this.input}`,
				);
		}
	}

	private readCompound(): CompoundSelector {
		const compound: CompoundSelector = {
			universal: false,
			tag: null,
			ids: [],
			classes: [],
			attrs: [],
			pseudos: [],
		};

		let matchedAny = false;

		const firstCode = this.peekCode();
		if (firstCode === 42) {
			compound.universal = true;
			this.pos++;
			matchedAny = true;
		} else if (isIdentStartCode(firstCode) || firstCode === 92) {
			const rawTag = this.readIdent();
			compound.rawTag = rawTag;
			switch (rawTag) {
				case 'div':
				case 'span':
				case 'a':
				case 'p':
				case 'li':
				case 'ul':
				case 'ol':
				case 'img':
				case 'svg':
				case 'path':
				case 'section':
				case 'article':
				case 'header':
				case 'footer':
				case 'nav':
				case 'main':
				case 'aside':
				case 'form':
				case 'input':
				case 'button':
				case 'label':
				case 'select':
				case 'textarea':
				case 'table':
				case 'tr':
				case 'td':
					compound.tag = rawTag;
					break;
				default:
					compound.tag = rawTag.toLowerCase();
					break;
			}
			matchedAny = true;
		}

		while (this.pos < this.len) {
			const ch = this.peek();
			if (ch === '#') {
				this.pos++;
				const id = this.readIdent();
				if (!id) {
					throw new SyntaxError(
						`Expected id after '#' in selector: ${this.input}`,
					);
				}
				compound.ids.push(id);
				matchedAny = true;
			} else if (ch === '.') {
				this.pos++;
				const cls = this.readIdent();
				if (!cls) {
					throw new SyntaxError(
						`Expected class name after '.' in selector: ${this.input}`,
					);
				}
				compound.classes.push(cls);
				matchedAny = true;
			} else if (ch === '[') {
				compound.attrs.push(this.readAttr());
				matchedAny = true;
			} else if (ch === ':') {
				compound.pseudos.push(this.readPseudo());
				matchedAny = true;
			} else {
				break;
			}
		}

		if (!matchedAny) {
			throw new SyntaxError(
				`Unexpected token '${this.peek()}' at position ${this.pos} in selector: ${this.input}`,
			);
		}
		return compound;
	}

	parseList(): ComplexSelector[] {
		const list: ComplexSelector[] = [];
		this.skipWs();
		if (this.pos >= this.len) {
			throw new SyntaxError('Empty selector');
		}

		while (this.pos < this.len) {
			const compoundsLeftToRight: CompoundSelector[] = [];
			const combinatorsLeftToRight: Combinator[] = [];

			const startCh = this.peek();
			if (this.allowRelative) {
				compoundsLeftToRight.push({
					universal: false,
					tag: null,
					ids: [],
					classes: [],
					attrs: [],
					pseudos: [{ kind: 'scope' }],
				});
				if (startCh === '>' || startCh === '+' || startCh === '~') {
					combinatorsLeftToRight.push(startCh);
					this.pos++;
					this.skipWs();
				} else {
					combinatorsLeftToRight.push(' ');
				}
			}
			compoundsLeftToRight.push(this.readCompound());

			while (this.pos < this.len) {
				const hadWs = this.skipWs();
				if (this.pos >= this.len || this.peek() === ',') break;

				const ch = this.peek();
				if (ch === '>' || ch === '+' || ch === '~') {
					combinatorsLeftToRight.push(ch);
					this.pos++;
					this.skipWs();
					compoundsLeftToRight.push(this.readCompound());
				} else if (hadWs) {
					combinatorsLeftToRight.push(' ');
					compoundsLeftToRight.push(this.readCompound());
				} else {
					throw new SyntaxError(
						`Unexpected character '${ch}' in selector: ${this.input}`,
					);
				}
			}

			// Reverse into right-to-left order for fast bottom-up element matching.
			list.push({
				compounds: compoundsLeftToRight.reverse(),
				combinators: combinatorsLeftToRight.reverse(),
			});

			this.skipWs();
			if (this.peek() === ',') {
				this.pos++;
				this.skipWs();
				if (this.pos >= this.len) {
					throw new SyntaxError(`Trailing comma in selector: ${this.input}`);
				}
			}
		}

		return list;
	}
}

export function parseNthExpr(raw: string): NthExpr {
	if (raw === 'odd') return { a: 2, b: 1 };
	if (raw === 'even') return { a: 2, b: 0 };
	if (raw.length === 1) {
		const c0 = raw.charCodeAt(0);
		if (c0 >= 48 && c0 <= 57) return { a: 0, b: c0 - 48 };
	} else if (raw === '2n') {
		return { a: 2, b: 0 };
	} else if (raw === '2n+1') {
		return { a: 2, b: 1 };
	}
	// Fast inline An+B parser for common ASCII forms (avoids regex/alloc).
	const rLen = raw.length;
	let p = 0;
	while (p < rLen) {
		const c = raw.charCodeAt(p);
		if (c === 32 || (c >= 9 && c <= 13)) p++;
		else break;
	}
	let e = rLen;
	while (e > p) {
		const c = raw.charCodeAt(e - 1);
		if (c === 32 || (c >= 9 && c <= 13)) e--;
		else break;
	}
	const span = e - p;
	if (span > 0) {
		if (span === 3) {
			if (
				(raw.charCodeAt(p) | 32) === 111 &&
				(raw.charCodeAt(p + 1) | 32) === 100 &&
				(raw.charCodeAt(p + 2) | 32) === 100
			) {
				return { a: 2, b: 1 };
			}
		} else if (span === 4) {
			if (
				(raw.charCodeAt(p) | 32) === 101 &&
				(raw.charCodeAt(p + 1) | 32) === 118 &&
				(raw.charCodeAt(p + 2) | 32) === 101 &&
				(raw.charCodeAt(p + 3) | 32) === 110
			) {
				return { a: 2, b: 0 };
			}
		}
		let sign = 1;
		let q = p;
		const c0 = raw.charCodeAt(q);
		if (c0 === 43) {
			q++;
		} else if (c0 === 45) {
			sign = -1;
			q++;
		}
		let digits = 0;
		let num = 0;
		while (q < e) {
			const dc = raw.charCodeAt(q);
			if (dc < 48 || dc > 57) break;
			num = num * 10 + (dc - 48);
			digits++;
			q++;
		}
		if (q === e && digits > 0 && digits <= 15) {
			return { a: 0, b: sign * num };
		}
		if (q < e && (raw.charCodeAt(q) | 32) === 110 && digits <= 15) {
			const aVal = digits > 0 ? sign * num : sign;
			q++;
			while (q < e) {
				const wc = raw.charCodeAt(q);
				if (wc === 32 || (wc >= 9 && wc <= 13)) q++;
				else break;
			}
			if (q === e) return { a: aVal, b: 0 };
			const sChar = raw.charCodeAt(q);
			if (sChar === 43 || sChar === 45) {
				const bSign = sChar === 45 ? -1 : 1;
				q++;
				while (q < e) {
					const wc = raw.charCodeAt(q);
					if (wc === 32 || (wc >= 9 && wc <= 13)) q++;
					else break;
				}
				let bDigits = 0;
				let bNum = 0;
				while (q < e) {
					const dc = raw.charCodeAt(q);
					if (dc < 48 || dc > 57) break;
					bNum = bNum * 10 + (dc - 48);
					bDigits++;
					q++;
				}
				if (q === e && bDigits > 0 && bDigits <= 15) {
					return { a: aVal, b: bSign * bNum };
				}
			}
		}
	}
	const slen = e - p;
	if (
		slen === 3 &&
		(raw.charCodeAt(p) | 32) === 111 &&
		(raw.charCodeAt(p + 1) | 32) === 100 &&
		(raw.charCodeAt(p + 2) | 32) === 100
	)
		return { a: 2, b: 1 };
	if (
		slen === 4 &&
		(raw.charCodeAt(p) | 32) === 101 &&
		(raw.charCodeAt(p + 1) | 32) === 118 &&
		(raw.charCodeAt(p + 2) | 32) === 101 &&
		(raw.charCodeAt(p + 3) | 32) === 110
	)
		return { a: 2, b: 0 };
	const s = raw.slice(p, e).toLowerCase();
	if (s === 'odd') return { a: 2, b: 1 };
	if (s === 'even') return { a: 2, b: 0 };

	const nthMatch = NTH_FALLBACK_RE.exec(s);
	if (nthMatch) {
		const aStr = nthMatch[1];
		const a =
			aStr === '' || aStr === '+'
				? 1
				: aStr === '-'
					? -1
					: Number.parseInt(aStr, 10);
		const b = nthMatch[2] ? Number.parseInt(nthMatch[2] + nthMatch[3], 10) : 0;
		return { a, b };
	}

	if (NTH_INT_RE.test(s)) {
		return { a: 0, b: Number.parseInt(s, 10) };
	}

	throw new SyntaxError(`Invalid An+B expression: ${raw}`);
}

export function matchesNth(index1Based: number, expr: NthExpr): boolean {
	const { a, b } = expr;
	if (a === 0) return index1Based === b;
	const diff = index1Based - b;
	if (diff === 0) return true;
	if (a > 0) return diff > 0 && diff % a === 0;
	return diff < 0 && diff % a === 0;
}

function tryParseSimpleSelector(key: string): ComplexSelector[] | null {
	const len = key.length;
	if (len === 0) return null;
	let i = 0;
	let tag: string | null = null;
	let ids: string[] | null = null;
	let classes: string[] | null = null;
	const c0 = key.charCodeAt(0);
	if ((c0 >= 97 && c0 <= 122) || c0 === 95 || c0 === 45) {
		i = 1;
		while (i < len) {
			const c = key.charCodeAt(i);
			if (
				(c >= 97 && c <= 122) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 45
			) {
				i++;
			} else {
				break;
			}
		}
		tag = key.slice(0, i);
	} else if (c0 !== 46 && c0 !== 35) {
		return null;
	}
	while (i < len) {
		const sigil = key.charCodeAt(i);
		if (sigil !== 46 && sigil !== 35) return null;
		const start = ++i;
		if (start >= len) return null;
		const first = key.charCodeAt(start);
		if (!(
			(first >= 97 && first <= 122) ||
			(first >= 65 && first <= 90) ||
			first === 95 ||
			first === 45
		)) {
			return null;
		}
		i++;
		while (i < len) {
			const c = key.charCodeAt(i);
			if (
				(c >= 97 && c <= 122) ||
				(c >= 65 && c <= 90) ||
				(c >= 48 && c <= 57) ||
				c === 95 ||
				c === 45
			) {
				i++;
			} else {
				break;
			}
		}
		const name = key.slice(start, i);
		if (sigil === 35) {
			if (ids === null) ids = [name];
			else ids.push(name);
		} else {
			if (classes === null) classes = [name];
			else classes.push(name);
		}
	}
	return [
		{
			compounds: [
				{
					universal: false,
					tag,
					ids: ids ?? [],
					classes: classes ?? [],
					attrs: [],
					pseudos: [],
				},
			],
			combinators: [],
		},
	];
}

function parseSelectorListInternal(
	selector: string,
	depth: number,
	allowRelative = false,
): ComplexSelector[] {
	if (depth > MAX_SELECTOR_NESTING_DEPTH) {
		throw new SyntaxError('Selector nesting depth exceeded');
	}
	if (depth === 0 && selectorCache) {
		const direct = selectorCache.get(selector);
		if (direct) return direct;
	}
	const key = selector.trim();
	if (!key) {
		throw new SyntaxError('Empty selector');
	}
	if (depth === 0) {
		if (selectorCache) {
			if (key !== selector) {
				const cached = selectorCache.get(key);
				if (cached) return cached;
			}
		} else {
			selectorCache = new Map();
		}
	}

	const parsed =
		(!allowRelative ? tryParseSimpleSelector(key) : null) ??
		new SelectorParser(key, depth, allowRelative).parseList();
	if (depth === 0 && selectorCache) {
		if (selectorCache.size >= MAX_CACHE_SIZE) {
			const evictCount = Math.max(1, MAX_CACHE_SIZE >> 3);
			let removed = 0;
			for (const oldKey of selectorCache.keys()) {
				selectorCache.delete(oldKey);
				if (++removed >= evictCount) break;
			}
		}
		selectorCache.set(key, parsed);
	}
	return parsed;
}

function splitTopLevelSelectorList(input: string): string[] {
	const parts: string[] = [];
	let start = 0;
	let parenDepth = 0;
	let bracketDepth = 0;
	let quote = 0;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		if (quote !== 0) {
			if (ch === 92) {
				i++;
			} else if (ch === quote) {
				quote = 0;
			}
			continue;
		}
		if (ch === 34 || ch === 39) {
			quote = ch;
		} else if (ch === 91) {
			bracketDepth++;
		} else if (ch === 93 && bracketDepth > 0) {
			bracketDepth--;
		} else if (ch === 40 && bracketDepth === 0) {
			parenDepth++;
		} else if (ch === 41 && bracketDepth === 0 && parenDepth > 0) {
			parenDepth--;
		} else if (ch === 44 && parenDepth === 0 && bracketDepth === 0) {
			parts.push(input.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(input.slice(start));
	return parts;
}

function parseForgivingSelectorList(
	selector: string,
	depth: number,
): ComplexSelector[] {
	if (depth > MAX_SELECTOR_NESTING_DEPTH) {
		throw new SyntaxError('Selector nesting depth exceeded');
	}
	const out: ComplexSelector[] = [];
	for (const rawPart of splitTopLevelSelectorList(selector)) {
		const part = rawPart.trim();
		if (!part) continue;
		try {
			const parsed = new SelectorParser(part, depth, false).parseList();
			for (const sel of parsed) out.push(sel);
		} catch (err) {
			if (
				err instanceof SyntaxError &&
				err.message === 'Selector nesting depth exceeded'
			) {
				throw err;
			}
			// Forgiving selector list drops invalid branches per CSS Selectors Level 4.
		}
	}
	return out;
}

export function parseSelectorList(selector: string): ComplexSelector[] {
	return parseSelectorListInternal(selector, 0);
}

function compareSpecificity(a: Specificity, b: Specificity): number {
	if (a[0] !== b[0]) return a[0] - b[0];
	if (a[1] !== b[1]) return a[1] - b[1];
	return a[2] - b[2];
}

export function maxSpecificity(list: ComplexSelector[]): Specificity {
	let best: Specificity = [0, 0, 0];
	for (const sel of list) {
		const spec = complexSpecificity(sel);
		if (compareSpecificity(spec, best) > 0) {
			best = spec;
		}
	}
	return best;
}

export function complexSpecificity(selector: ComplexSelector): Specificity {
	let a = 0;
	let b = 0;
	let c = 0;
	for (const compound of selector.compounds) {
		if (compound.tag) c += 1;
		a += compound.ids.length;
		b += compound.classes.length + compound.attrs.length;
		for (const pseudo of compound.pseudos) {
			if (pseudo.kind === 'where') {
				// :where() always contributes zero specificity per CSS Selectors Level 4.
				continue;
			}
			if (
				pseudo.kind === 'not' ||
				pseudo.kind === 'is' ||
				pseudo.kind === 'has'
			) {
				const sub = maxSpecificity(pseudo.selectors);
				a += sub[0];
				b += sub[1];
				c += sub[2];
				if (pseudo.kind === 'has' && sub[1] > 0) {
					// Relative selectors inside :has() include a synthetic leading :scope anchor.
					b -= 1;
				}
			} else if (
				(pseudo.kind === 'nth-child' || pseudo.kind === 'nth-last-child') &&
				pseudo.of
			) {
				// CSS Selectors L4 adds the max specificity of the `of S` list.
				const sub = maxSpecificity(pseudo.of);
				a += sub[0];
				b += 1 + sub[1];
				c += sub[2];
			} else if (pseudo.kind === 'unknown' && pseudo.name.startsWith('::')) {
				c += 1;
			} else {
				b += 1;
			}
		}
	}
	return [a, b, c];
}

const SPECIFICITY_CACHE_MAX = 2048;
const SPECIFICITY_CACHE_EVICT_BATCH = Math.max(1, SPECIFICITY_CACHE_MAX >> 3);
const specificityCache = new Map<string, Specificity>();

function isSimpleIdentStartCode(ch: number): boolean {
	return (
		(ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 45
	);
}

function isSimpleIdentCharCode(ch: number): boolean {
	return isSimpleIdentStartCode(ch) || (ch >= 48 && ch <= 57);
}

// Fast specificity scan for ASCII tag/universal/id/class selectors with
// standard combinators, avoiding full AST construction on cache misses.
function fastSimpleSpecificity(selector: string): Specificity | null {
	const len = selector.length;
	let i = 0;
	while (i < len && isWhitespaceCode(selector.charCodeAt(i))) i++;
	if (i === len) return null;
	let a = 0;
	let b = 0;
	let c = 0;
	let needCompound = true;
	let sawAny = false;
	while (i < len) {
		const ch = selector.charCodeAt(i);
		if (isWhitespaceCode(ch)) {
			while (i < len && isWhitespaceCode(selector.charCodeAt(i))) i++;
			if (i === len) break;
			const nxt = selector.charCodeAt(i);
			if (nxt === 62 || nxt === 43 || nxt === 126) {
				if (needCompound) return null;
				i++;
				while (i < len && isWhitespaceCode(selector.charCodeAt(i))) i++;
			}
			needCompound = true;
			continue;
		}
		if (ch === 62 || ch === 43 || ch === 126) {
			if (needCompound) return null;
			i++;
			while (i < len && isWhitespaceCode(selector.charCodeAt(i))) i++;
			needCompound = true;
			continue;
		}
		let hasTag = false;
		if (ch === 42) {
			i++;
			hasTag = true;
		} else if (isSimpleIdentStartCode(ch)) {
			i++;
			while (i < len && isSimpleIdentCharCode(selector.charCodeAt(i))) i++;
			c++;
			hasTag = true;
		}
		let hasSub = false;
		while (i < len) {
			const s = selector.charCodeAt(i);
			if (s === 35 || s === 46) {
				i++;
				if (i >= len || !isSimpleIdentStartCode(selector.charCodeAt(i))) {
					return null;
				}
				i++;
				while (i < len && isSimpleIdentCharCode(selector.charCodeAt(i))) i++;
				if (s === 35) a++;
				else b++;
				hasSub = true;
			} else {
				break;
			}
		}
		if (!hasTag && !hasSub) return null;
		if (i < len) {
			const end = selector.charCodeAt(i);
			if (!isWhitespaceCode(end) && end !== 62 && end !== 43 && end !== 126) {
				return null;
			}
		}
		needCompound = false;
		sawAny = true;
	}
	if (!sawAny || needCompound) return null;
	return [a, b, c];
}

export function computeSpecificity(selector: string): Specificity {
	let cached = specificityCache.get(selector);
	if (cached === undefined) {
		cached =
			fastSimpleSpecificity(selector) ??
			maxSpecificity(parseSelectorList(selector));
		if (specificityCache.size >= SPECIFICITY_CACHE_MAX) {
			let removed = 0;
			for (const oldKey of specificityCache.keys()) {
				specificityCache.delete(oldKey);
				if (++removed >= SPECIFICITY_CACHE_EVICT_BATCH) break;
			}
		}
		specificityCache.set(selector, cached);
	}
	return [cached[0], cached[1], cached[2]];
}

function hasWhitespaceToken(haystack: string, needle: string): boolean {
	const needleLen = needle.length;
	const hayLen = haystack.length;
	if (needleLen === 0 || needleLen > hayLen) return false;
	let pos = 0;
	while (pos <= hayLen - needleLen) {
		const idx = haystack.indexOf(needle, pos);
		if (idx < 0) return false;
		const beforeOk =
			idx === 0 || isWhitespaceCode(haystack.charCodeAt(idx - 1));
		const afterIdx = idx + needleLen;
		const afterOk =
			afterIdx === hayLen || isWhitespaceCode(haystack.charCodeAt(afterIdx));
		if (beforeOk && afterOk) return true;
		pos = idx + 1;
	}
	return false;
}

// HTML Living Standard attributes matched ASCII case-insensitively on HTML
// elements in HTML documents unless the selector carries the explicit `s` flag.
const HTML_ASCII_CI_ATTRS = new Set([
	'accept',
	'accept-charset',
	'align',
	'alink',
	'axis',
	'bgcolor',
	'charset',
	'checked',
	'clear',
	'codetype',
	'color',
	'compact',
	'declare',
	'defer',
	'dir',
	'direction',
	'disabled',
	'enctype',
	'face',
	'frame',
	'hreflang',
	'http-equiv',
	'lang',
	'language',
	'link',
	'media',
	'method',
	'multiple',
	'nohref',
	'noresize',
	'noshade',
	'nowrap',
	'readonly',
	'rel',
	'rev',
	'rules',
	'scope',
	'scrolling',
	'selected',
	'shape',
	'target',
	'text',
	'type',
	'valign',
	'valuetype',
	'vlink',
]);

const ATTR_UPPER_RE = /[A-Z]/;
// eslint-disable-next-line no-control-regex
const ATTR_NON_ASCII_RE = /[^\x00-\x7f]/;

function asciiLowerAttrValue(s: string): string {
	if (!ATTR_UPPER_RE.test(s)) return s;
	if (!ATTR_NON_ASCII_RE.test(s)) return s.toLowerCase();
	let out = '';
	let start = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			out += s.slice(start, i) + String.fromCharCode(c + 32);
			start = i + 1;
		}
	}
	return start === 0 ? s : out + s.slice(start);
}

function matchAttr(el: SelectorElement, attr: AttrSelector): boolean {
	const isXmlDoc =
		(el as { _ownerDocument?: { _isXML?: boolean } })._ownerDocument?._isXML ===
		true;
	const ns = (el as { namespaceURI?: string | null }).namespaceURI;
	const isHtmlEl =
		!isXmlDoc &&
		(ns === null || ns === undefined || ns === 'http://www.w3.org/1999/xhtml');
	const attrName = !isHtmlEl && attr.rawName ? attr.rawName : attr.name;
	if (attr.operator === null) {
		return el.hasAttribute(attrName);
	}
	const raw = el.getAttribute(attrName);
	if (raw === null) return false;

	const useAsciiCI =
		!attr.caseInsensitive && attr.htmlAsciiCI === true && isHtmlEl;
	const actual = attr.caseInsensitive
		? raw.toLowerCase()
		: useAsciiCI
			? asciiLowerAttrValue(raw)
			: raw;
	const expected = attr.caseInsensitive
		? (attr.matchValue ?? (attr.value ?? '').toLowerCase())
		: useAsciiCI
			? (attr.matchValue ?? asciiLowerAttrValue(attr.value ?? ''))
			: (attr.value ?? '');

	switch (attr.operator) {
		case '=':
			return actual === expected;
		case '~=': {
			if (!expected || (attr.hasWhitespace ?? HAS_WS_RE.test(expected))) {
				return false;
			}
			return hasWhitespaceToken(actual, expected);
		}
		case '|=':
			return (
				actual === expected ||
				actual.startsWith(
					attr.caseInsensitive || useAsciiCI
						? (attr.dashPrefix ?? `${expected}-`)
						: `${expected}-`,
				)
			);
		case '^=':
			return expected.length > 0 && actual.startsWith(expected);
		case '$=':
			return expected.length > 0 && actual.endsWith(expected);
		case '*=':
			return expected.length > 0 && actual.includes(expected);
	}
}

interface ParentNodeLike {
	readonly nodeType: number;
	readonly childNodes?: readonly { readonly nodeType: number }[];
}

interface ParentSiblingCache {
	childCount: number;
	firstChild: object | undefined;
	lastChild: object | undefined;
	totalElements: number;
	indexMap: Map<SelectorElement, number>;
	rawIndices: number[];
	firstOfType: Map<string, SelectorElement> | null;
	lastOfType: Map<string, SelectorElement> | null;
	typeCounts: Map<string, number> | null;
	typeIndexMap: Map<SelectorElement, number> | null;
	filteredMaps: WeakMap<
		ComplexSelector[],
		{ total: number; indexMap: Map<SelectorElement, number> }
	> | null;
	firstMatchIdx: WeakMap<CompoundSelector, number> | null;
	lastMatchIdx: WeakMap<CompoundSelector, number> | null;
}

const SIBLING_CACHE_THRESHOLD = 16;
let siblingCacheMap: WeakMap<object, ParentSiblingCache> | null = null;
let lastSiblingParent: object | null = null;
let lastSiblingCache: ParentSiblingCache | null = null;
let siblingCacheClearScheduled = false;

function scheduleSiblingCacheClear(): void {
	if (siblingCacheClearScheduled) return;
	siblingCacheClearScheduled = true;
	queueMicrotask(() => {
		siblingCacheClearScheduled = false;
		lastSiblingParent = null;
		lastSiblingCache = null;
		siblingCacheMap = null;
	});
}

function buildParentSiblingCache(
	childNodes: readonly { readonly nodeType: number }[],
): ParentSiblingCache {
	const indexMap = new Map<SelectorElement, number>();
	const rawIndices: number[] = [];
	const len = childNodes.length;
	let elemIdx = 0;
	for (let i = 0; i < len; i++) {
		const child = childNodes[i];
		if (child.nodeType === 1) {
			elemIdx++;
			indexMap.set(child as unknown as SelectorElement, elemIdx);
			rawIndices.push(i);
		}
	}
	return {
		childCount: len,
		firstChild: len > 0 ? childNodes[0] : undefined,
		lastChild: len > 0 ? childNodes[len - 1] : undefined,
		totalElements: elemIdx,
		indexMap,
		rawIndices,
		firstOfType: null,
		lastOfType: null,
		typeCounts: null,
		typeIndexMap: null,
		filteredMaps: null,
		firstMatchIdx: null,
		lastMatchIdx: null,
	};
}

function getParentSiblingCache(el: SelectorElement): ParentSiblingCache | null {
	const parent = el.parentNode as ParentNodeLike | null;
	if (!parent) return null;
	const childNodes = parent.childNodes;
	if (!childNodes || childNodes.length <= SIBLING_CACHE_THRESHOLD) return null;

	const len = childNodes.length;
	let cache =
		lastSiblingParent === parent
			? lastSiblingCache
			: (siblingCacheMap?.get(parent) ?? null);

	if (cache) {
		if (
			cache.childCount === len &&
			cache.firstChild === childNodes[0] &&
			cache.lastChild === childNodes[len - 1]
		) {
			const idx = cache.indexMap.get(el);
			if (idx !== undefined && childNodes[cache.rawIndices[idx - 1]] === el) {
				lastSiblingParent = parent;
				lastSiblingCache = cache;
				return cache;
			}
		}
	}

	cache = buildParentSiblingCache(childNodes);
	if (!siblingCacheMap) siblingCacheMap = new WeakMap();
	siblingCacheMap.set(parent, cache);
	lastSiblingParent = parent;
	lastSiblingCache = cache;
	scheduleSiblingCacheClear();
	return cache;
}

function ensureTypeMaps(
	cache: ParentSiblingCache,
	childNodes: readonly { readonly nodeType: number }[],
): void {
	if (cache.firstOfType !== null) return;
	const firstOfType = new Map<string, SelectorElement>();
	const lastOfType = new Map<string, SelectorElement>();
	const typeCounts = new Map<string, number>();
	const typeIndexMap = new Map<SelectorElement, number>();
	const rawIndices = cache.rawIndices;
	for (let i = 0; i < rawIndices.length; i++) {
		const child = childNodes[rawIndices[i]] as unknown as SelectorElement;
		const tag = child.localName;
		if (!firstOfType.has(tag)) firstOfType.set(tag, child);
		lastOfType.set(tag, child);
		const nextCount = (typeCounts.get(tag) ?? 0) + 1;
		typeCounts.set(tag, nextCount);
		typeIndexMap.set(child, nextCount);
	}
	cache.firstOfType = firstOfType;
	cache.lastOfType = lastOfType;
	cache.typeCounts = typeCounts;
	cache.typeIndexMap = typeIndexMap;
}

function elementIndexFromStart(el: SelectorElement): number {
	const cache = getParentSiblingCache(el);
	if (cache) {
		const idx = cache.indexMap.get(el);
		if (idx !== undefined) return idx;
	}
	let idx = 1;
	let prev = el.previousElementSibling;
	while (prev) {
		idx++;
		prev = prev.previousElementSibling;
	}
	return idx;
}

function elementIndexFromEnd(el: SelectorElement): number {
	const cache = getParentSiblingCache(el);
	if (cache) {
		const idx = cache.indexMap.get(el);
		if (idx !== undefined) return cache.totalElements - idx + 1;
	}
	let idx = 1;
	let next = el.nextElementSibling;
	while (next) {
		idx++;
		next = next.nextElementSibling;
	}
	return idx;
}

function compoundUsesScope(compound: CompoundSelector): boolean {
	for (let i = 0; i < compound.pseudos.length; i++) {
		const p = compound.pseudos[i];
		if (p.kind === 'scope') return true;
		if ('selectors' in p && p.selectors) {
			for (let j = 0; j < p.selectors.length; j++) {
				const sub = p.selectors[j].compounds;
				for (let k = 0; k < sub.length; k++) {
					if (compoundUsesScope(sub[k])) return true;
				}
			}
		}
	}
	return false;
}

function hasPrecedingSiblingMatch(
	el: SelectorElement,
	target: CompoundSelector,
	scopeRoot?: SelectorElement | null,
): boolean {
	if (!scopeRoot || !compoundUsesScope(target)) {
		const cache = getParentSiblingCache(el);
		if (cache) {
			const elIdx = cache.indexMap.get(el);
			if (elIdx !== undefined) {
				let map = cache.firstMatchIdx;
				if (!map) {
					map = new WeakMap();
					cache.firstMatchIdx = map;
				}
				let first = map.get(target);
				if (first === undefined) {
					first = 0;
					const childNodes = (el.parentNode as ParentNodeLike).childNodes!;
					const raw = cache.rawIndices;
					for (let i = 0; i < raw.length; i++) {
						const child = childNodes[raw[i]] as unknown as SelectorElement;
						if (matchCompound(child, target, null)) {
							first = i + 1;
							break;
						}
					}
					map.set(target, first);
				}
				return first !== 0 && first < elIdx;
			}
		}
	}
	let prev = el.previousElementSibling;
	while (prev) {
		if (matchCompound(prev, target, scopeRoot)) return true;
		prev = prev.previousElementSibling;
	}
	return false;
}

function hasFollowingSiblingMatch(
	el: SelectorElement,
	target: CompoundSelector,
	scopeRoot?: SelectorElement | null,
): boolean {
	if (!scopeRoot || !compoundUsesScope(target)) {
		const cache = getParentSiblingCache(el);
		if (cache) {
			const elIdx = cache.indexMap.get(el);
			if (elIdx !== undefined) {
				let map = cache.lastMatchIdx;
				if (!map) {
					map = new WeakMap();
					cache.lastMatchIdx = map;
				}
				let last = map.get(target);
				if (last === undefined) {
					last = 0;
					const childNodes = (el.parentNode as ParentNodeLike).childNodes!;
					const raw = cache.rawIndices;
					for (let i = raw.length - 1; i >= 0; i--) {
						const child = childNodes[raw[i]] as unknown as SelectorElement;
						if (matchCompound(child, target, null)) {
							last = i + 1;
							break;
						}
					}
					map.set(target, last);
				}
				return last > elIdx;
			}
		}
	}
	let next = el.nextElementSibling;
	while (next) {
		if (matchCompound(next, target, el)) return true;
		next = next.nextElementSibling;
	}
	return false;
}

function getFilteredSiblingMap(
	cache: ParentSiblingCache,
	childNodes: readonly { readonly nodeType: number }[],
	ofSelectors: ComplexSelector[],
): { total: number; indexMap: Map<SelectorElement, number> } {
	let map = cache.filteredMaps;
	if (!map) {
		map = new WeakMap();
		cache.filteredMaps = map;
	}
	let entry = map.get(ofSelectors);
	if (entry) return entry;
	const indexMap = new Map<SelectorElement, number>();
	let count = 0;
	const raw = cache.rawIndices;
	for (let i = 0; i < raw.length; i++) {
		const node = childNodes[raw[i]] as SelectorElement;
		if (matchesParsedList(node, ofSelectors, null)) {
			indexMap.set(node, ++count);
		}
	}
	entry = { total: count, indexMap };
	map.set(ofSelectors, entry);
	return entry;
}

const scopePseudoCache = new WeakMap<ComplexSelector[], boolean>();

function usesScopePseudo(selectors: ComplexSelector[]): boolean {
	const cached = scopePseudoCache.get(selectors);
	if (cached !== undefined) return cached;
	let found = false;
	for (let i = 0; i < selectors.length && !found; i++) {
		const compounds = selectors[i].compounds;
		for (let j = 0; j < compounds.length && !found; j++) {
			const pseudos = compounds[j].pseudos;
			for (let k = 0; k < pseudos.length; k++) {
				const pseudo = pseudos[k];
				if (pseudo.kind === 'scope') {
					found = true;
					break;
				}
				if (
					(pseudo.kind === 'nth-child' || pseudo.kind === 'nth-last-child') &&
					pseudo.of &&
					usesScopePseudo(pseudo.of)
				) {
					found = true;
					break;
				}
				if (
					(pseudo.kind === 'not' ||
						pseudo.kind === 'is' ||
						pseudo.kind === 'where') &&
					usesScopePseudo(pseudo.selectors)
				) {
					found = true;
					break;
				}
			}
		}
	}
	scopePseudoCache.set(selectors, found);
	return found;
}

function elementFilteredIndexFromStart(
	el: SelectorElement,
	ofSelectors: ComplexSelector[],
	scopeRoot?: SelectorElement | null,
): number {
	if (!scopeRoot || !usesScopePseudo(ofSelectors)) {
		const cache = getParentSiblingCache(el);
		if (cache) {
			const childNodes = (el.parentNode as ParentNodeLike).childNodes!;
			const idx = getFilteredSiblingMap(
				cache,
				childNodes,
				ofSelectors,
			).indexMap.get(el);
			if (idx !== undefined) return idx;
		}
	}
	let idx = 1;
	let prev = el.previousElementSibling;
	while (prev) {
		if (matchesParsedList(prev, ofSelectors, scopeRoot)) idx++;
		prev = prev.previousElementSibling;
	}
	return idx;
}

function elementFilteredIndexFromEnd(
	el: SelectorElement,
	ofSelectors: ComplexSelector[],
	scopeRoot?: SelectorElement | null,
): number {
	if (!scopeRoot || !usesScopePseudo(ofSelectors)) {
		const cache = getParentSiblingCache(el);
		if (cache) {
			const childNodes = (el.parentNode as ParentNodeLike).childNodes!;
			const entry = getFilteredSiblingMap(cache, childNodes, ofSelectors);
			const idx = entry.indexMap.get(el);
			if (idx !== undefined) return entry.total - idx + 1;
		}
	}
	let idx = 1;
	let next = el.nextElementSibling;
	while (next) {
		if (matchesParsedList(next, ofSelectors, scopeRoot)) idx++;
		next = next.nextElementSibling;
	}
	return idx;
}

function elementTypeIndexFromStart(el: SelectorElement): number {
	const cache = getParentSiblingCache(el);
	if (cache) {
		ensureTypeMaps(cache, (el.parentNode as ParentNodeLike).childNodes!);
		const idx = cache.typeIndexMap!.get(el);
		if (idx !== undefined) return idx;
	}
	const tag = el.localName;
	let idx = 1;
	let prev = el.previousElementSibling;
	while (prev) {
		if (prev.localName === tag) idx++;
		prev = prev.previousElementSibling;
	}
	return idx;
}

function elementTypeIndexFromEnd(el: SelectorElement): number {
	const cache = getParentSiblingCache(el);
	if (cache) {
		ensureTypeMaps(cache, (el.parentNode as ParentNodeLike).childNodes!);
		const idx = cache.typeIndexMap!.get(el);
		if (idx !== undefined) {
			return cache.typeCounts!.get(el.localName)! - idx + 1;
		}
	}
	const tag = el.localName;
	let idx = 1;
	let next = el.nextElementSibling;
	while (next) {
		if (next.localName === tag) idx++;
		next = next.nextElementSibling;
	}
	return idx;
}

function getDocActiveElement(el: SelectorElement): SelectorElement | null {
	const owner = el as {
		_ownerDocument?: { _vdomActiveElement?: SelectorElement | null } | null;
		ownerDocument?: { _vdomActiveElement?: SelectorElement | null } | null;
	};
	const doc = owner._ownerDocument ?? owner.ownerDocument ?? null;
	return doc?._vdomActiveElement ?? null;
}

function isEmptyElement(el: SelectorElement): boolean {
	const children = el.childNodes;
	for (let i = 0; i < children.length; i++) {
		const child = children[i];
		if (child.nodeType === 1) return false;
		if (child.nodeType === 3 && (child.data?.length ?? 0) > 0) return false;
	}
	return true;
}

// Reusable watermarked DFS stack for :has() traversal (reentrant across nested :has()).
const hasDfsStack: SelectorElement[] = [];
let hasDfsTop = 0;

function someDescendant(
	root: SelectorElement,
	target: CompoundSelector | null,
	relSel: ComplexSelector | null,
	scopeRoot: SelectorElement,
): boolean {
	const base = hasDfsTop;
	let sp = base;
	const children = root._childNodes ?? root.childNodes;
	for (let i = children.length - 1; i >= 0; i--) {
		const child = children[i];
		if (child.nodeType === 1) {
			hasDfsStack[sp++] = child as unknown as SelectorElement;
		}
	}
	hasDfsTop = sp;
	try {
		while (sp > base) {
			const cur = hasDfsStack[--sp];
			hasDfsStack[sp] = undefined as unknown as SelectorElement;
			hasDfsTop = sp;
			if (
				target !== null
					? matchCompound(cur, target, scopeRoot)
					: matchesComplex(cur, relSel!, scopeRoot)
			) {
				return true;
			}
			const curChildren = cur._childNodes ?? cur.childNodes;
			for (let i = curChildren.length - 1; i >= 0; i--) {
				const child = curChildren[i];
				if (child.nodeType === 1) {
					hasDfsStack[sp++] = child as unknown as SelectorElement;
				}
			}
			hasDfsTop = sp;
		}
		return false;
	} finally {
		for (let i = base; i < sp; i++) {
			hasDfsStack[i] = undefined as unknown as SelectorElement;
		}
		hasDfsTop = base;
	}
}

function hasDeeperCombinator(relSel: ComplexSelector): boolean {
	const limit = relSel.combinators.length - 1;
	for (let i = 0; i < limit; i++) {
		const c = relSel.combinators[i];
		if (c === ' ' || c === '>') return true;
	}
	return false;
}

function matchRelativeHas(
	el: SelectorElement,
	relSel: ComplexSelector,
): boolean {
	const len = relSel.compounds.length;
	const leading = len >= 2 ? relSel.combinators[len - 2] : ' ';

	if (len === 2) {
		const target = relSel.compounds[0];
		switch (leading) {
			case '>': {
				const children = el._childNodes ?? el.childNodes;
				for (let i = 0; i < children.length; i++) {
					const child = children[i];
					if (
						child.nodeType === 1 &&
						matchCompound(child as unknown as SelectorElement, target, el)
					) {
						return true;
					}
				}
				return false;
			}
			case '+': {
				const next = el.nextElementSibling;
				return next !== null && matchCompound(next, target, el);
			}
			case '~': {
				return hasFollowingSiblingMatch(el, target);
			}
			default:
				return someDescendant(el, target, null, el);
		}
	}

	switch (leading) {
		case '>': {
			if (hasDeeperCombinator(relSel)) {
				return someDescendant(el, null, relSel, el);
			}
			const children = el._childNodes ?? el.childNodes;
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				if (
					child.nodeType === 1 &&
					matchesComplex(child as unknown as SelectorElement, relSel, el)
				) {
					return true;
				}
			}
			return false;
		}
		case '+':
		case '~': {
			const needsDesc = hasDeeperCombinator(relSel);
			let next = el.nextElementSibling;
			while (next) {
				if (matchesComplex(next, relSel, el)) return true;
				if (needsDesc && someDescendant(next, null, relSel, el)) {
					return true;
				}
				next = next.nextElementSibling;
			}
			return false;
		}
		default:
			return someDescendant(el, null, relSel, el);
	}
}

function matchHas(el: SelectorElement, selectors: ComplexSelector[]): boolean {
	for (let i = 0; i < selectors.length; i++) {
		if (matchRelativeHas(el, selectors[i])) return true;
	}
	return false;
}

function isDisableableElement(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'input' ||
		tag === 'select' ||
		tag === 'textarea' ||
		tag === 'optgroup' ||
		tag === 'option' ||
		tag === 'fieldset'
	);
}

function isSimpleLowerLang(s: string): boolean {
	if (s.length === 2) {
		const c0 = s.charCodeAt(0);
		const c1 = s.charCodeAt(1);
		return c0 >= 97 && c0 <= 122 && c1 >= 97 && c1 <= 122;
	}
	if (s.length === 5 && s.charCodeAt(2) === 45) {
		const c0 = s.charCodeAt(0);
		const c1 = s.charCodeAt(1);
		const c3 = s.charCodeAt(3);
		const c4 = s.charCodeAt(4);
		return (
			c0 >= 97 &&
			c0 <= 122 &&
			c1 >= 97 &&
			c1 <= 122 &&
			c3 >= 97 &&
			c3 <= 122 &&
			c4 >= 97 &&
			c4 <= 122
		);
	}
	return false;
}

function normalizeInputType(rawType: string): string {
	switch (rawType) {
		case 'text':
		case 'search':
		case 'url':
		case 'tel':
		case 'email':
		case 'password':
		case 'number':
		case 'hidden':
		case 'range':
		case 'color':
		case 'checkbox':
		case 'radio':
		case 'file':
		case 'submit':
		case 'image':
		case 'reset':
		case 'button':
		case 'date':
		case 'month':
		case 'week':
		case 'time':
		case 'datetime-local':
			return rawType;
		default:
			return rawType.toLowerCase();
	}
}

function isReadWriteElement(el: SelectorElement): boolean {
	const tag = el.localName;
	if (tag === 'textarea') {
		return !isDisabledElement(el) && !el.hasAttribute('readonly');
	}
	if (tag === 'input') {
		if (isDisabledElement(el) || el.hasAttribute('readonly')) return false;
		const rawType = el.getAttribute('type');
		if (rawType === null) return true;
		const type = normalizeInputType(rawType);
		return (
			type !== 'hidden' &&
			type !== 'range' &&
			type !== 'color' &&
			type !== 'checkbox' &&
			type !== 'radio' &&
			type !== 'file' &&
			type !== 'submit' &&
			type !== 'image' &&
			type !== 'reset' &&
			type !== 'button'
		);
	}
	let cur: SelectorElement | null = el;
	while (cur !== null) {
		const ce = cur.getAttribute('contenteditable');
		if (ce !== null) {
			if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
			if (ce === 'false') return false;
			if (ce.length === 4) {
				return (
					(ce.charCodeAt(0) | 32) === 116 &&
					(ce.charCodeAt(1) | 32) === 114 &&
					(ce.charCodeAt(2) | 32) === 117 &&
					(ce.charCodeAt(3) | 32) === 101
				);
			}
			return ce.length === 14 && ce.toLowerCase() === 'plaintext-only';
		}
		cur = cur.parentElement;
	}
	return false;
}

function isDisabledElement(el: SelectorElement): boolean {
	const tag = el.localName;
	if (!isDisableableElement(tag)) return false;
	if (el.hasAttribute('disabled')) return true;
	const rawParent = (el as { _parentNode?: { nodeType: number } | null })
		._parentNode;
	let cur: { nodeType: number } | null =
		rawParent !== undefined ? rawParent : el.parentElement;
	if (
		tag === 'option' &&
		cur &&
		cur.nodeType === 1 &&
		(cur as SelectorElement).localName === 'optgroup' &&
		(cur as SelectorElement).hasAttribute('disabled')
	) {
		return true;
	}
	if (tag === 'optgroup' || tag === 'option') {
		return false;
	}
	// Direct _parentNode walk avoids VirtualElement.parentElement getter overhead.
	let prevChild: SelectorElement = el;
	while (cur && cur.nodeType === 1) {
		const curEl = cur as SelectorElement;
		if (curEl.localName === 'fieldset' && curEl.hasAttribute('disabled')) {
			// HTML 4.10.16: descendants of the fieldset's first <legend> child stay enabled.
			const children = curEl._childNodes ?? curEl.childNodes;
			let firstLegend: SelectorElement | null = null;
			for (let i = 0; i < children.length; i++) {
				const ch = children[i];
				if (
					ch.nodeType === 1 &&
					(ch as SelectorElement).localName === 'legend'
				) {
					firstLegend = ch as SelectorElement;
					break;
				}
			}
			if (firstLegend !== prevChild) return true;
		}
		prevChild = curEl;
		const nextParent = (curEl as { _parentNode?: { nodeType: number } | null })
			._parentNode;
		cur = nextParent !== undefined ? nextParent : curEl.parentElement;
	}
	return false;
}

function evaluateElementValidity(
	el: SelectorElement,
	tag: string,
): boolean | null {
	if (
		tag === 'input' ||
		tag === 'select' ||
		tag === 'textarea' ||
		tag === 'button' ||
		tag === 'output' ||
		tag === 'object'
	) {
		const raw = el as {
			willValidate?: boolean;
			validity?: { valid?: boolean };
		};
		if (raw.willValidate === false) return true;
		if (raw.validity && typeof raw.validity.valid === 'boolean') {
			return raw.validity.valid;
		}
		return null;
	}
	if (tag === 'form') {
		const formEl = el as { elements?: Iterable<SelectorElement> };
		if (!formEl.elements) return null;
		for (const ctrl of formEl.elements) {
			const v = evaluateElementValidity(ctrl, ctrl.localName);
			if (v === false) return false;
		}
		return true;
	}
	if (tag === 'fieldset') {
		const kids = el._childNodes;
		const stack = kids ? kids.slice() : [];
		while (stack.length > 0) {
			const cur = stack.pop()!;
			if (cur.nodeType === 1) {
				const curEl = cur as SelectorElement;
				const v = evaluateElementValidity(curEl, curEl.localName);
				if (v === false) return false;
			}
			const sub = (cur as SelectorElement)._childNodes;
			if (sub) {
				for (let i = sub.length - 1; i >= 0; i--) stack.push(sub[i]);
			}
		}
		return true;
	}
	return null;
}

function matchPseudo(
	el: SelectorElement,
	pseudo: PseudoSelector,
	scopeRoot?: SelectorElement | null,
): boolean {
	switch (pseudo.kind) {
		case 'first-child':
			return el.parentNode !== null && el.previousElementSibling === null;
		case 'last-child':
			return el.parentNode !== null && el.nextElementSibling === null;
		case 'only-child':
			return (
				el.parentNode !== null &&
				el.previousElementSibling === null &&
				el.nextElementSibling === null
			);
		case 'first-of-type': {
			if (el.parentNode === null) return false;
			let prev = el.previousElementSibling;
			if (prev === null) return true;
			if (prev.localName === el.localName) return false;
			const cache = getParentSiblingCache(el);
			if (cache) {
				ensureTypeMaps(cache, (el.parentNode as ParentNodeLike).childNodes!);
				return cache.firstOfType!.get(el.localName) === el;
			}
			prev = prev.previousElementSibling;
			while (prev) {
				if (prev.localName === el.localName) return false;
				prev = prev.previousElementSibling;
			}
			return true;
		}
		case 'last-of-type': {
			if (el.parentNode === null) return false;
			let next = el.nextElementSibling;
			if (next === null) return true;
			if (next.localName === el.localName) return false;
			const cache = getParentSiblingCache(el);
			if (cache) {
				ensureTypeMaps(cache, (el.parentNode as ParentNodeLike).childNodes!);
				return cache.lastOfType!.get(el.localName) === el;
			}
			next = next.nextElementSibling;
			while (next) {
				if (next.localName === el.localName) return false;
				next = next.nextElementSibling;
			}
			return true;
		}
		case 'only-of-type': {
			if (el.parentNode === null) return false;
			const cache = getParentSiblingCache(el);
			if (cache) {
				ensureTypeMaps(cache, (el.parentNode as ParentNodeLike).childNodes!);
				return (
					cache.firstOfType!.get(el.localName) === el &&
					cache.lastOfType!.get(el.localName) === el
				);
			}
			let prev = el.previousElementSibling;
			while (prev) {
				if (prev.localName === el.localName) return false;
				prev = prev.previousElementSibling;
			}
			let next = el.nextElementSibling;
			while (next) {
				if (next.localName === el.localName) return false;
				next = next.nextElementSibling;
			}
			return true;
		}
		case 'empty':
			return isEmptyElement(el);
		case 'root':
			return el.parentNode !== null && el.parentNode.nodeType === 9;
		case 'disabled':
			return isDisabledElement(el);
		case 'enabled':
			return isDisableableElement(el.localName) && !isDisabledElement(el);
		case 'checked': {
			const tag = el.localName;
			const live = el as {
				checked?: boolean;
				selected?: boolean;
				type?: string;
			};
			if (tag === 'option') {
				return typeof live.selected === 'boolean'
					? live.selected
					: el.hasAttribute('selected');
			}
			if (tag === 'input') {
				const isChecked =
					typeof live.checked === 'boolean'
						? live.checked
						: el.hasAttribute('checked');
				// Fast bail before reading live.type or lowercasing when unchecked.
				if (!isChecked) return false;
				const rawType =
					typeof live.type === 'string'
						? live.type
						: (el.getAttribute('type') ?? '');
				const lower = normalizeInputType(rawType);
				return lower === 'checkbox' || lower === 'radio';
			}
			return false;
		}
		case 'indeterminate': {
			const tag = el.localName;
			if (tag === 'progress') {
				return !el.hasAttribute('value');
			}
			if (tag === 'input') {
				const live = el as {
					indeterminate?: boolean;
					checked?: boolean;
					type?: string;
					name?: string;
					form?: SelectorElement | null;
					getRootNode?: () => { readonly nodeType: number };
				};
				const rawType =
					typeof live.type === 'string'
						? live.type
						: (el.getAttribute('type') ?? 'text');
				const rawLen = rawType.length;
				const type =
					rawType === 'checkbox' || rawType === 'radio'
						? rawType
						: rawLen === 8 || rawLen === 5
							? rawType.toLowerCase()
							: '';
				if (type === 'checkbox') {
					return live.indeterminate === true;
				}
				if (type === 'radio') {
					if (
						live.checked === true ||
						(live.checked === undefined && el.hasAttribute('checked'))
					) {
						return false;
					}
					const name =
						typeof live.name === 'string'
							? live.name
							: (el.getAttribute('name') ?? '');
					if (!name) return true;
					type WalkNode = {
						readonly nodeType: number;
						readonly childNodes?: readonly WalkNode[];
					};
					const liveRoot = el as { getRootNode?: () => WalkNode };
					const scope: WalkNode | null =
						live.form ?? (liveRoot.getRootNode ? liveRoot.getRootNode() : null);
					if (!scope) return true;
					const stack: WalkNode[] = [scope];
					while (stack.length > 0) {
						const cur = stack.pop()!;
						if (cur.nodeType === 1) {
							const curEl = cur as SelectorElement;
							if (curEl.localName === 'input') {
								const curLive = curEl as {
									checked?: boolean;
									type?: string;
									name?: string;
									form?: SelectorElement | null;
								};
								const rawCurType =
									typeof curLive.type === 'string'
										? curLive.type
										: (curEl.getAttribute('type') ?? '');
								if (
									rawCurType.length === 5 &&
									(rawCurType === 'radio' ||
										rawCurType.toLowerCase() === 'radio')
								) {
									const curName =
										typeof curLive.name === 'string'
											? curLive.name
											: (curEl.getAttribute('name') ?? '');
									const sameForm =
										live.form !== undefined ? curLive.form === live.form : true;
									if (
										curName === name &&
										sameForm &&
										(curLive.checked === true ||
											(curLive.checked === undefined &&
												curEl.hasAttribute('checked')))
									) {
										return false;
									}
								}
							}
						}
						const ch = cur.childNodes;
						if (ch) {
							for (let i = ch.length - 1; i >= 0; i--) {
								stack.push(ch[i]);
							}
						}
					}
					return true;
				}
			}
			return false;
		}
		case 'read-write':
			return isReadWriteElement(el);
		case 'read-only':
			return !isReadWriteElement(el);
		case 'lang': {
			const tags = pseudo.tags;
			if (tags.length === 0) return false;
			let lang = '';
			let cur: SelectorElement | null = el;
			while (cur !== null) {
				const attr = cur.getAttribute('lang');
				if (attr !== null) {
					lang = isSimpleLowerLang(attr) ? attr : attr.trim().toLowerCase();
					break;
				}
				const xmlLang = cur.getAttribute('xml:lang');
				if (xmlLang !== null) {
					lang = isSimpleLowerLang(xmlLang)
						? xmlLang
						: xmlLang.trim().toLowerCase();
					break;
				}
				cur = cur.parentElement;
			}
			if (!lang) return false;
			for (let i = 0; i < tags.length; i++) {
				const range = tags[i];
				if (range === '*') return true;
				if (
					lang === range ||
					(lang.length > range.length &&
						lang.charCodeAt(range.length) === 45 &&
						lang.startsWith(range))
				) {
					return true;
				}
			}
			return false;
		}
		case 'dir': {
			const wanted = pseudo.value;
			if (wanted !== 'ltr' && wanted !== 'rtl') return false;
			let resolved: 'ltr' | 'rtl' = 'ltr';
			let cur: SelectorElement | null = el;
			while (cur !== null) {
				const attr = cur.getAttribute('dir');
				if (attr !== null && attr.length >= 3) {
					if (attr === 'ltr' || attr === 'rtl') {
						resolved = attr;
						break;
					}
					let s = 0;
					let e = attr.length;
					while (
						s < e &&
						(attr.charCodeAt(s) === 32 ||
							(attr.charCodeAt(s) >= 9 && attr.charCodeAt(s) <= 13))
					)
						s++;
					while (
						e > s &&
						(attr.charCodeAt(e - 1) === 32 ||
							(attr.charCodeAt(e - 1) >= 9 && attr.charCodeAt(e - 1) <= 13))
					)
						e--;
					if (
						(s < attr.length && attr.charCodeAt(s) > 127) ||
						(e > 0 && attr.charCodeAt(e - 1) > 127)
					) {
						const lower = attr.trim().toLowerCase();
						if (lower === 'ltr' || lower === 'rtl') {
							resolved = lower;
							break;
						}
					} else if (e - s === 3) {
						const c0 = attr.charCodeAt(s) | 32;
						const c1 = attr.charCodeAt(s + 1) | 32;
						const c2 = attr.charCodeAt(s + 2) | 32;
						if (c0 === 108 && c1 === 116 && c2 === 114) {
							resolved = 'ltr';
							break;
						}
						if (c0 === 114 && c1 === 116 && c2 === 108) {
							resolved = 'rtl';
							break;
						}
					}
				}
				cur = cur.parentElement;
			}
			return resolved === wanted;
		}
		case 'required': {
			const tag = el.localName;
			return (
				(tag === 'input' || tag === 'select' || tag === 'textarea') &&
				el.hasAttribute('required')
			);
		}
		case 'optional': {
			const tag = el.localName;
			return (
				(tag === 'input' || tag === 'select' || tag === 'textarea') &&
				!el.hasAttribute('required')
			);
		}
		case 'valid':
		case 'invalid': {
			const tag = el.localName;
			const isValid = evaluateElementValidity(el, tag);
			if (isValid === null) return false;
			return pseudo.kind === 'valid' ? isValid : !isValid;
		}
		case 'in-range':
		case 'out-of-range': {
			if (el.localName !== 'input') return false;
			const raw = el as {
				willValidate?: boolean;
				value?: unknown;
				validity?: { rangeUnderflow?: boolean; rangeOverflow?: boolean };
			};
			if (raw.willValidate === false) return false;
			const rawType = el.getAttribute('type');
			if (
				!rawType ||
				rawType === 'text' ||
				rawType === 'password' ||
				rawType === 'checkbox' ||
				rawType === 'radio' ||
				rawType === 'hidden' ||
				rawType === 'email' ||
				rawType === 'search'
			) {
				return false;
			}
			const rawLen = rawType.length;
			const type =
				rawType === 'number' ||
				rawType === 'range' ||
				rawType === 'date' ||
				rawType === 'month' ||
				rawType === 'week' ||
				rawType === 'time' ||
				rawType === 'datetime-local'
					? rawType
					: rawLen === 4 || rawLen === 5 || rawLen === 6 || rawLen === 14
						? rawType.toLowerCase()
						: '';
			if (
				type !== 'number' &&
				type !== 'range' &&
				type !== 'date' &&
				type !== 'month' &&
				type !== 'week' &&
				type !== 'time' &&
				type !== 'datetime-local'
			) {
				return false;
			}
			const minAttr = el.getAttribute('min');
			const maxAttr = el.getAttribute('max');
			const hasMinAttr = minAttr !== null && minAttr !== '';
			const hasMaxAttr = maxAttr !== null && maxAttr !== '';
			if (!hasMinAttr && !hasMaxAttr) return false;
			const rawVal =
				typeof raw.value === 'string'
					? raw.value
					: (el.getAttribute('value') ?? '');
			if (rawVal === '') return false;
			let outOfRange: boolean;
			if (type === 'number' || type === 'range') {
				const num = Number(rawVal);
				if (!Number.isFinite(num)) return false;
				const minNum = hasMinAttr ? Number(minAttr) : NaN;
				const maxNum = hasMaxAttr ? Number(maxAttr) : NaN;
				const hasMin = hasMinAttr && Number.isFinite(minNum);
				const hasMax = hasMaxAttr && Number.isFinite(maxNum);
				if (!hasMin && !hasMax) return false;
				outOfRange = (hasMin && num < minNum) || (hasMax && num > maxNum);
			} else if (raw.validity) {
				outOfRange = Boolean(
					raw.validity.rangeUnderflow || raw.validity.rangeOverflow,
				);
			} else {
				outOfRange =
					(hasMinAttr && rawVal < minAttr) || (hasMaxAttr && rawVal > maxAttr);
			}
			return pseudo.kind === 'out-of-range' ? outOfRange : !outOfRange;
		}
		case 'default': {
			const tag = el.localName;
			if (tag === 'option') {
				return el.hasAttribute('selected');
			}
			if (tag === 'input') {
				const rawType = el.getAttribute('type');
				if (!rawType || rawType === 'text') return false;
				const type = normalizeInputType(rawType);
				if (type === 'checkbox' || type === 'radio') {
					return el.hasAttribute('checked');
				}
				if (type !== 'submit' && type !== 'image') return false;
			} else if (tag === 'button') {
				const rawTypeAttr = el.getAttribute('type');
				if (rawTypeAttr === 'reset' || rawTypeAttr === 'button') return false;
				if (
					rawTypeAttr &&
					rawTypeAttr !== 'submit' &&
					(rawTypeAttr.length === 5 || rawTypeAttr.length === 6)
				) {
					const rawType = rawTypeAttr.toLowerCase();
					if (rawType === 'reset' || rawType === 'button') return false;
				}
			} else {
				return false;
			}
			// Find owning <form> via live .form property or ancestor walk.
			let form: SelectorElement | null =
				(el as { form?: SelectorElement | null }).form ?? null;
			if (!form) {
				let cur = el.parentElement;
				while (cur) {
					if (cur.localName === 'form') {
						form = cur;
						break;
					}
					cur = cur.parentElement;
				}
			}
			if (!form) return false;
			const isSubmitBtn = (cand: SelectorElement): boolean => {
				if (cand.localName === 'button') {
					const rawT = cand.getAttribute('type');
					if (!rawT || rawT === 'submit') return true;
					if (rawT === 'reset' || rawT === 'button') return false;
					if (rawT.length !== 5 && rawT.length !== 6) return true;
					const t = rawT.toLowerCase();
					return t !== 'reset' && t !== 'button';
				}
				if (cand.localName === 'input') {
					const rawT = cand.getAttribute('type');
					if (!rawT || rawT === 'text') return false;
					if (rawT === 'submit' || rawT === 'image') return true;
					if (rawT.length !== 5 && rawT.length !== 6) return false;
					const t = rawT.toLowerCase();
					return t === 'submit' || t === 'image';
				}
				return false;
			};
			const elems = (form as { elements?: Iterable<SelectorElement> }).elements;
			if (elems) {
				for (const item of elems) {
					if (isSubmitBtn(item)) return item === el;
				}
				return false;
			}
			const stack: SelectorElement[] = [];
			const kids = form._childNodes ?? form.childNodes;
			for (let i = kids.length - 1; i >= 0; i--) {
				if (kids[i].nodeType === 1) stack.push(kids[i] as SelectorElement);
			}
			while (stack.length > 0) {
				const cur = stack.pop()!;
				if (isSubmitBtn(cur)) return cur === el;
				const sub = cur._childNodes ?? cur.childNodes;
				for (let i = sub.length - 1; i >= 0; i--) {
					if (sub[i].nodeType === 1) stack.push(sub[i] as SelectorElement);
				}
			}
			return false;
		}
		case 'defined': {
			const tag = el.localName;
			if (!tag.includes('-')) return true;
			const ceState = (el as { _customElementState?: string })
				._customElementState;
			if (ceState === 'defined' || ceState === 'precustomized') return true;
			if (ceState === 'undefined' || ceState === 'failed') return false;
			const owner = el as {
				_ownerDocument?: {
					_windowObject?: {
						customElements?: { get?: (name: string) => unknown };
					} | null;
				} | null;
				ownerDocument?: {
					_windowObject?: {
						customElements?: { get?: (name: string) => unknown };
					} | null;
				} | null;
			};
			const ce = (owner._ownerDocument ?? owner.ownerDocument)?._windowObject
				?.customElements;
			return typeof ce?.get === 'function' ? ce.get(tag) !== undefined : false;
		}
		case 'link':
		case 'any-link': {
			const tag = el.localName;
			return (tag === 'a' || tag === 'area') && el.hasAttribute('href');
		}
		case 'placeholder-shown': {
			const tag = el.localName;
			if (tag !== 'input' && tag !== 'textarea') return false;
			if (tag === 'input') {
				const rawType = el.getAttribute('type') ?? 'text';
				const type = normalizeInputType(rawType);
				if (
					type !== 'text' &&
					type !== 'search' &&
					type !== 'url' &&
					type !== 'tel' &&
					type !== 'email' &&
					type !== 'password' &&
					type !== 'number'
				) {
					return false;
				}
			}
			const placeholder = el.getAttribute('placeholder');
			if (!placeholder) return false;
			const live = el as { value?: unknown };
			const value =
				typeof live.value === 'string'
					? live.value
					: (el.getAttribute('value') ?? '');
			return value.length === 0;
		}
		case 'scope':
			if (scopeRoot === undefined) {
				return el.parentNode !== null && el.parentNode.nodeType === 9;
			}
			return scopeRoot !== null && el === scopeRoot;
		case 'popover-open':
			return (el as { _popoverOpen?: boolean })._popoverOpen === true;
		case 'modal':
			return (el as { _isModalOpen?: boolean })._isModalOpen === true;
		case 'open': {
			const openLike = el as { open?: boolean; _popoverOpen?: boolean };
			return openLike.open === true || openLike._popoverOpen === true;
		}
		case 'focus':
			return getDocActiveElement(el) === el;
		case 'focus-visible': {
			if (getDocActiveElement(el) !== el) return false;
			const tag = el.localName;
			if (tag === 'textarea') return true;
			if (tag === 'input') {
				const rawType =
					el.getAttribute('type') ?? (el as { type?: string }).type ?? 'text';
				switch (rawType) {
					case 'text':
					case 'search':
					case 'url':
					case 'tel':
					case 'email':
					case 'password':
					case 'number':
					case 'date':
					case 'month':
					case 'week':
					case 'time':
					case 'datetime-local':
						return true;
					case 'hidden':
					case 'range':
					case 'color':
					case 'checkbox':
					case 'radio':
					case 'file':
					case 'submit':
					case 'image':
					case 'reset':
					case 'button':
						return false;
					default: {
						const lower = rawType.toLowerCase();
						return (
							lower === 'text' ||
							lower === 'search' ||
							lower === 'url' ||
							lower === 'tel' ||
							lower === 'email' ||
							lower === 'password' ||
							lower === 'number' ||
							lower === 'date' ||
							lower === 'month' ||
							lower === 'week' ||
							lower === 'time' ||
							lower === 'datetime-local'
						);
					}
				}
			}
			const ce = el.getAttribute('contenteditable');
			if (ce !== null) {
				if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
				if (ce.length === 4) {
					return (
						(ce.charCodeAt(0) | 32) === 116 &&
						(ce.charCodeAt(1) | 32) === 114 &&
						(ce.charCodeAt(2) | 32) === 117 &&
						(ce.charCodeAt(3) | 32) === 101
					);
				}
				if (ce.length === 14 && ce.toLowerCase() === 'plaintext-only')
					return true;
			}
			return false;
		}
		case 'target': {
			const id = el.id;
			if (!id) return false;
			const owner = el as {
				_ownerDocument?: {
					location?: { hash?: string } | null;
					url?: string;
					URL?: string;
					documentURI?: string;
				} | null;
				ownerDocument?: {
					location?: { hash?: string } | null;
					url?: string;
					URL?: string;
					documentURI?: string;
				} | null;
			};
			const doc = owner._ownerDocument ?? owner.ownerDocument ?? null;
			if (!doc) return false;
			let rawHash = '';
			if (typeof doc.location?.hash === 'string') {
				rawHash = doc.location.hash;
			} else {
				const rawUrl = doc.url ?? doc.URL ?? doc.documentURI ?? '';
				const hashIdx = rawUrl.indexOf('#');
				if (hashIdx >= 0) rawHash = rawUrl.slice(hashIdx);
			}
			if (rawHash.length > 0 && rawHash.charCodeAt(0) === 35) {
				rawHash = rawHash.slice(1);
			}
			if (!rawHash) return false;
			let decoded = rawHash;
			if (rawHash.includes('%')) {
				try {
					decoded = decodeURIComponent(rawHash);
				} catch {
					// Keep raw fragment when percent-encoding is malformed.
				}
			}
			return id === decoded;
		}
		case 'focus-within': {
			const active = getDocActiveElement(el);
			if (!active) return false;
			let cur: SelectorElement | null = active;
			while (cur) {
				if (cur === el) return true;
				if (cur.parentElement) {
					cur = cur.parentElement;
					continue;
				}
				const parentNode = cur.parentNode as {
					readonly nodeType: number;
					readonly host?: SelectorElement | null;
				} | null;
				cur =
					parentNode && parentNode.nodeType === 11 && parentNode.host
						? parentNode.host
						: null;
			}
			return false;
		}
		case 'nth-child':
			if (el.parentNode === null) return false;
			if (pseudo.of) {
				if (!matchesParsedList(el, pseudo.of, scopeRoot)) return false;
				return matchesNth(
					elementFilteredIndexFromStart(el, pseudo.of, scopeRoot),
					pseudo.expr,
				);
			}
			return matchesNth(elementIndexFromStart(el), pseudo.expr);
		case 'nth-last-child':
			if (el.parentNode === null) return false;
			if (pseudo.of) {
				if (!matchesParsedList(el, pseudo.of, scopeRoot)) return false;
				return matchesNth(
					elementFilteredIndexFromEnd(el, pseudo.of, scopeRoot),
					pseudo.expr,
				);
			}
			return matchesNth(elementIndexFromEnd(el), pseudo.expr);
		case 'nth-of-type':
			if (el.parentNode === null) return false;
			return matchesNth(elementTypeIndexFromStart(el), pseudo.expr);
		case 'nth-last-of-type':
			if (el.parentNode === null) return false;
			return matchesNth(elementTypeIndexFromEnd(el), pseudo.expr);
		case 'not':
			return !matchesParsedList(el, pseudo.selectors, scopeRoot);
		case 'is':
		case 'where':
			return matchesParsedList(el, pseudo.selectors, scopeRoot);
		case 'has':
			return matchHas(el, pseudo.selectors);
		case 'unknown':
			return false;
	}
}

export function matchCompound(
	el: SelectorElement,
	compound: CompoundSelector,
	scopeRoot?: SelectorElement | null,
): boolean {
	if (compound.tag !== null) {
		const isXmlDoc =
			(el as { _ownerDocument?: { _isXML?: boolean } })._ownerDocument
				?._isXML === true;
		const ns = (el as { namespaceURI?: string | null }).namespaceURI;
		if (
			isXmlDoc ||
			(ns !== null && ns !== undefined && ns !== 'http://www.w3.org/1999/xhtml')
		) {
			if (el.localName !== (compound.rawTag ?? compound.tag)) return false;
		} else {
			const ln = el.localName;
			const tag = compound.tag;
			if (
				ln !== tag &&
				(ln.length !== tag.length ||
					(ln.charCodeAt(0) | 32) !== (tag.charCodeAt(0) | 32) ||
					ln.toLowerCase() !== tag)
			) {
				return false;
			}
		}
	}
	const ids = compound.ids;
	const idLen = ids.length;
	if (idLen === 1) {
		if (el.id !== ids[0]) return false;
	} else if (idLen > 1) {
		const elId = el.id;
		for (let i = 0; i < idLen; i++) {
			if (elId !== ids[i]) return false;
		}
	}
	const classes = compound.classes;
	const clsLen = classes.length;
	if (clsLen === 1) {
		if (!el.hasClass(classes[0])) return false;
	} else if (clsLen > 1) {
		for (let i = 0; i < clsLen; i++) {
			if (!el.hasClass(classes[i])) return false;
		}
	}
	const attrs = compound.attrs;
	const attrLen = attrs.length;
	if (attrLen > 0) {
		for (let i = 0; i < attrLen; i++) {
			if (!matchAttr(el, attrs[i])) return false;
		}
	}
	const pseudos = compound.pseudos;
	const pseudoLen = pseudos.length;
	if (pseudoLen > 0) {
		for (let i = 0; i < pseudoLen; i++) {
			if (!matchPseudo(el, pseudos[i], scopeRoot)) return false;
		}
	}
	return true;
}

const failedMaskPool: Array<Map<SelectorElement, number>> = [];
const MEMO_STEP_THRESHOLD = 16;
let activeBacktrackSteps = 0;
let activeFailedMask: Map<SelectorElement, number> | null = null;

function recordFailedMask(el: SelectorElement, bit: number): void {
	const failed = activeFailedMask;
	if (failed === null) {
		if (++activeBacktrackSteps > MEMO_STEP_THRESHOLD) {
			activeFailedMask = failedMaskPool.pop() ?? new Map();
			activeFailedMask.set(el, bit);
		}
		return;
	}
	failed.set(el, (failed.get(el) ?? 0) | bit);
}

function recordFailedMatch(
	failed: Map<SelectorElement, Set<number>> | null,
	el: SelectorElement,
	index: number,
): void {
	if (!failed) return;
	let set = failed.get(el);
	if (!set) {
		set = new Set();
		failed.set(el, set);
	}
	set.add(index);
}

function matchComplexFromMask(
	el: SelectorElement,
	selector: ComplexSelector,
	index: number,
	useMemo: boolean,
	scopeRoot?: SelectorElement | null,
): boolean {
	const bit = 1 << index;
	if (
		useMemo &&
		activeFailedMask !== null &&
		((activeFailedMask.get(el) ?? 0) & bit) !== 0
	) {
		return false;
	}
	if (!matchCompound(el, selector.compounds[index], scopeRoot)) {
		if (useMemo) recordFailedMask(el, bit);
		return false;
	}
	if (index === selector.compounds.length - 1) {
		return true;
	}

	const combinator = selector.combinators[index];
	const nextIndex = index + 1;

	switch (combinator) {
		case '>': {
			const parent = el.parentElement;
			if (
				parent !== null &&
				matchComplexFromMask(parent, selector, nextIndex, useMemo, scopeRoot)
			) {
				return true;
			}
			if (useMemo) recordFailedMask(el, bit);
			return false;
		}
		case ' ': {
			let ancestor = el.parentElement;
			while (ancestor) {
				if (
					matchComplexFromMask(
						ancestor,
						selector,
						nextIndex,
						useMemo,
						scopeRoot,
					)
				) {
					return true;
				}
				ancestor = ancestor.parentElement;
			}
			if (useMemo) recordFailedMask(el, bit);
			return false;
		}
		case '+': {
			const prev = el.previousElementSibling;
			if (
				prev !== null &&
				matchComplexFromMask(prev, selector, nextIndex, useMemo, scopeRoot)
			) {
				return true;
			}
			if (useMemo) recordFailedMask(el, bit);
			return false;
		}
		case '~': {
			let prev = el.previousElementSibling;
			while (prev) {
				if (
					matchComplexFromMask(prev, selector, nextIndex, useMemo, scopeRoot)
				) {
					return true;
				}
				prev = prev.previousElementSibling;
			}
			if (useMemo) recordFailedMask(el, bit);
			return false;
		}
	}
}

function matchComplexFrom(
	el: SelectorElement,
	selector: ComplexSelector,
	index: number,
	failed: Map<SelectorElement, Set<number>> | null,
	scopeRoot?: SelectorElement | null,
): boolean {
	if (failed?.get(el)?.has(index)) {
		return false;
	}
	if (!matchCompound(el, selector.compounds[index], scopeRoot)) {
		recordFailedMatch(failed, el, index);
		return false;
	}
	if (index === selector.compounds.length - 1) {
		return true;
	}

	const combinator = selector.combinators[index];
	const nextIndex = index + 1;

	switch (combinator) {
		case '>': {
			const parent = el.parentElement;
			if (
				parent !== null &&
				matchComplexFrom(parent, selector, nextIndex, failed, scopeRoot)
			) {
				return true;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
		case ' ': {
			let ancestor = el.parentElement;
			while (ancestor) {
				if (
					matchComplexFrom(ancestor, selector, nextIndex, failed, scopeRoot)
				) {
					return true;
				}
				ancestor = ancestor.parentElement;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
		case '+': {
			const prev = el.previousElementSibling;
			if (
				prev !== null &&
				matchComplexFrom(prev, selector, nextIndex, failed, scopeRoot)
			) {
				return true;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
		case '~': {
			let prev = el.previousElementSibling;
			while (prev) {
				if (matchComplexFrom(prev, selector, nextIndex, failed, scopeRoot)) {
					return true;
				}
				prev = prev.previousElementSibling;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
	}
}

export function matchesComplex(
	el: SelectorElement,
	selector: ComplexSelector,
	scopeRoot?: SelectorElement | null,
): boolean {
	const compounds = selector.compounds;
	if (!matchCompound(el, compounds[0], scopeRoot)) {
		return false;
	}
	const len = compounds.length;
	if (len === 1) {
		return true;
	}
	const combinators = selector.combinators;
	if (len === 2) {
		const target = compounds[1];
		switch (combinators[0]) {
			case '>': {
				const parent = el.parentElement;
				return parent !== null && matchCompound(parent, target, scopeRoot);
			}
			case ' ': {
				let ancestor = el.parentElement;
				while (ancestor) {
					if (matchCompound(ancestor, target, scopeRoot)) return true;
					ancestor = ancestor.parentElement;
				}
				return false;
			}
			case '+': {
				const prev = el.previousElementSibling;
				return prev !== null && matchCompound(prev, target, scopeRoot);
			}
			case '~': {
				return hasPrecedingSiblingMatch(el, target, scopeRoot);
			}
		}
	}

	// Only selectors with >= 2 backtracking combinators (' ' or '~') can revisit
	// the same (element, index) pair and require a memoization map.
	let backtrackCount = 0;
	for (let i = 0; i < combinators.length; i++) {
		const c = combinators[i];
		if (c === ' ' || c === '~') {
			backtrackCount++;
		}
	}

	if (backtrackCount === 0) {
		let cur: SelectorElement | null = el;
		for (let i = 0; i < combinators.length; i++) {
			cur =
				combinators[i] === '>' ? cur.parentElement : cur.previousElementSibling;
			if (cur === null || !matchCompound(cur, compounds[i + 1], scopeRoot)) {
				return false;
			}
		}
		return true;
	}

	const firstComb = combinators[0];
	if (backtrackCount < 2 || len <= 31) {
		const useMemo = backtrackCount >= 2;
		const prevSteps = activeBacktrackSteps;
		const prevMask = activeFailedMask;
		if (useMemo) {
			activeBacktrackSteps = 0;
			activeFailedMask = null;
		}
		try {
			switch (firstComb) {
				case '>': {
					const parent = el.parentElement;
					return (
						parent !== null &&
						matchComplexFromMask(parent, selector, 1, useMemo, scopeRoot)
					);
				}
				case ' ': {
					let ancestor = el.parentElement;
					while (ancestor) {
						if (
							matchComplexFromMask(ancestor, selector, 1, useMemo, scopeRoot)
						) {
							return true;
						}
						ancestor = ancestor.parentElement;
					}
					return false;
				}
				case '+': {
					const prev = el.previousElementSibling;
					return (
						prev !== null &&
						matchComplexFromMask(prev, selector, 1, useMemo, scopeRoot)
					);
				}
				case '~': {
					let prev = el.previousElementSibling;
					while (prev) {
						if (matchComplexFromMask(prev, selector, 1, useMemo, scopeRoot)) {
							return true;
						}
						prev = prev.previousElementSibling;
					}
					return false;
				}
			}
		} finally {
			if (useMemo) {
				if (activeFailedMask !== null) {
					activeFailedMask.clear();
					if (failedMaskPool.length < 8) {
						failedMaskPool.push(activeFailedMask);
					}
				}
				activeBacktrackSteps = prevSteps;
				activeFailedMask = prevMask;
			}
		}
	}

	const failed = new Map<SelectorElement, Set<number>>();
	switch (firstComb) {
		case '>': {
			const parent = el.parentElement;
			return (
				parent !== null &&
				matchComplexFrom(parent, selector, 1, failed, scopeRoot)
			);
		}
		case ' ': {
			let ancestor = el.parentElement;
			while (ancestor) {
				if (matchComplexFrom(ancestor, selector, 1, failed, scopeRoot)) {
					return true;
				}
				ancestor = ancestor.parentElement;
			}
			return false;
		}
		case '+': {
			const prev = el.previousElementSibling;
			return (
				prev !== null && matchComplexFrom(prev, selector, 1, failed, scopeRoot)
			);
		}
		case '~': {
			let prev = el.previousElementSibling;
			while (prev) {
				if (matchComplexFrom(prev, selector, 1, failed, scopeRoot)) return true;
				prev = prev.previousElementSibling;
			}
			return false;
		}
	}
}

export function matchesParsedList(
	el: SelectorElement,
	selectors: ComplexSelector[],
	scopeRoot?: SelectorElement | null,
): boolean {
	const len = selectors.length;
	if (len === 1) return matchesComplex(el, selectors[0], scopeRoot);
	for (let i = 0; i < len; i++) {
		if (matchesComplex(el, selectors[i], scopeRoot)) return true;
	}
	return false;
}

export function matchesSelector(
	el: SelectorElement,
	selector: string,
	scopeRoot?: SelectorElement | null,
): boolean {
	const parsed = parseSelectorList(selector);
	return matchesParsedList(el, parsed, scopeRoot);
}
