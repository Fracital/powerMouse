// Fast CSS selector parser, specificity calculator, and matcher for VirtualDOM
// and ScopedCSS. Keeps no global DOM references and allocates nothing on import.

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
	hasAttribute(name: string): boolean;
	getAttribute(name: string): string | null;
	hasClass(token: string): boolean;
}

export type AttrOperator = '=' | '~=' | '|=' | '^=' | '$=' | '*=';

export interface AttrSelector {
	name: string;
	operator: AttrOperator | null;
	value: string | null;
	caseInsensitive: boolean;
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
	| { kind: 'nth-child'; expr: NthExpr }
	| { kind: 'nth-last-child'; expr: NthExpr }
	| { kind: 'not'; selectors: ComplexSelector[] }
	| { kind: 'is'; selectors: ComplexSelector[] }
	| { kind: 'where'; selectors: ComplexSelector[] }
	| { kind: 'unknown'; name: string };

export interface CompoundSelector {
	universal: boolean;
	tag: string | null;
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

const MAX_CACHE_SIZE = 512;
let selectorCache: Map<string, ComplexSelector[]> | null = null;

function isIdentStart(ch: string): boolean {
	if (!ch) return false;
	const code = ch.charCodeAt(0);
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 45 ||
		code >= 128
	);
}

function isIdentChar(ch: string): boolean {
	if (!ch) return false;
	const code = ch.charCodeAt(0);
	return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isWhitespace(ch: string): boolean {
	return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

const MAX_SELECTOR_NESTING_DEPTH = 32;

class SelectorParser {
	private pos = 0;
	private readonly len: number;

	constructor(
		private readonly input: string,
		private readonly depth = 0,
	) {
		this.len = input.length;
	}

	private peek(offset = 0): string {
		return this.pos + offset < this.len ? this.input[this.pos + offset] : '';
	}

	private skipWs(): boolean {
		const start = this.pos;
		while (this.pos < this.len && isWhitespace(this.input[this.pos])) {
			this.pos++;
		}
		return this.pos > start;
	}

	private readIdent(): string {
		let out = '';
		while (this.pos < this.len) {
			const ch = this.input[this.pos];
			if (ch === '\\' && this.pos + 1 < this.len) {
				this.pos++;
				out += this.input[this.pos++];
			} else if (isIdentChar(ch)) {
				out += ch;
				this.pos++;
			} else {
				break;
			}
		}
		return out;
	}

	private readString(quote: string): string {
		this.pos++; // consume opening quote
		let out = '';
		while (this.pos < this.len) {
			const ch = this.input[this.pos++];
			if (ch === quote) return out;
			if (ch === '\\' && this.pos < this.len) {
				out += this.input[this.pos++];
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
		const name = this.readIdent().toLowerCase();
		if (!name) {
			throw new SyntaxError(
				`Expected attribute name in selector: ${this.input}`,
			);
		}
		this.skipWs();

		if (this.peek() === ']') {
			this.pos++;
			return { name, operator: null, value: null, caseInsensitive: false };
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
				!isWhitespace(this.input[this.pos]) &&
				this.input[this.pos] !== ']'
			) {
				if (this.input[this.pos] === '\\' && this.pos + 1 < this.len) {
					this.pos++;
					raw += this.input[this.pos++];
				} else {
					raw += this.input[this.pos++];
				}
			}
			value = raw;
		}

		this.skipWs();
		let caseInsensitive = false;
		const flag = this.peek();
		if (flag === 'i' || flag === 'I') {
			caseInsensitive = true;
			this.pos++;
			this.skipWs();
		} else if (flag === 's' || flag === 'S') {
			caseInsensitive = false;
			this.pos++;
			this.skipWs();
		}

		if (this.peek() !== ']') {
			throw new SyntaxError(`Expected ']' in selector: ${this.input}`);
		}
		this.pos++;
		return { name, operator, value, caseInsensitive };
	}

	private readPseudo(): PseudoSelector {
		this.pos++; // consume ':'
		if (this.peek() === ':') {
			// Pseudo-elements (::before, ::after, etc.) do not match DOM elements directly.
			this.pos++;
			const name = this.readIdent().toLowerCase();
			if (this.peek() === '(') this.readBalancedParens();
			return { kind: 'unknown', name: `::${name}` };
		}
		const name = this.readIdent().toLowerCase();
		if (!name) {
			throw new SyntaxError(
				`Expected pseudo-class name in selector: ${this.input}`,
			);
		}
		if (this.peek() === '(') {
			const arg = this.readBalancedParens().trim();
			if (name === 'nth-child') {
				return { kind: 'nth-child', expr: parseNthExpr(arg) };
			}
			if (name === 'nth-last-child') {
				return { kind: 'nth-last-child', expr: parseNthExpr(arg) };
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
					parseSelectorListInternal(arg, this.depth + 1);
					return { kind: 'unknown', name };
				}
				return {
					kind: name,
					selectors: parseSelectorListInternal(arg, this.depth + 1),
				};
			}
			return { kind: 'unknown', name };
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
				return { kind: name };
			default:
				return { kind: 'unknown', name };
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

		if (this.peek() === '*') {
			compound.universal = true;
			this.pos++;
			matchedAny = true;
		} else if (isIdentStart(this.peek()) || this.peek() === '\\') {
			compound.tag = this.readIdent().toLowerCase();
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
	const s = raw.replace(/\s+/g, '').toLowerCase();
	if (s === 'odd') return { a: 2, b: 1 };
	if (s === 'even') return { a: 2, b: 0 };

	const match = /^([+-]?\d+)?n([+-]\d+)?$/.exec(s);
	if (match) {
		let a: number;
		if (match[1] === undefined) {
			a = 1;
		} else {
			a = Number.parseInt(match[1], 10);
		}
		const b = match[2] ? Number.parseInt(match[2], 10) : 0;
		return { a, b };
	}

	if (s.startsWith('-n')) {
		const rest = s.slice(2);
		if (!rest) return { a: -1, b: 0 };
		if (/^[+-]\d+$/.test(rest)) {
			return { a: -1, b: Number.parseInt(rest, 10) };
		}
	}
	if (s.startsWith('+n')) {
		const rest = s.slice(2);
		if (!rest) return { a: 1, b: 0 };
		if (/^[+-]\d+$/.test(rest)) {
			return { a: 1, b: Number.parseInt(rest, 10) };
		}
	}

	if (/^[+-]?\d+$/.test(s)) {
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

function parseSelectorListInternal(
	selector: string,
	depth: number,
): ComplexSelector[] {
	if (depth > MAX_SELECTOR_NESTING_DEPTH) {
		throw new SyntaxError('Selector nesting depth exceeded');
	}
	const key = selector.trim();
	if (!key) {
		throw new SyntaxError('Empty selector');
	}
	if (depth === 0) {
		if (selectorCache) {
			const cached = selectorCache.get(key);
			if (cached) return cached;
		} else {
			selectorCache = new Map();
		}
	}

	const parsed = new SelectorParser(key, depth).parseList();
	if (depth === 0 && selectorCache) {
		if (selectorCache.size >= MAX_CACHE_SIZE) {
			const firstKey = selectorCache.keys().next().value;
			if (firstKey !== undefined) selectorCache.delete(firstKey);
		}
		selectorCache.set(key, parsed);
	}
	return parsed;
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
			if (pseudo.kind === 'not' || pseudo.kind === 'is') {
				const sub = maxSpecificity(pseudo.selectors);
				a += sub[0];
				b += sub[1];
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

export function computeSpecificity(selector: string): Specificity {
	return maxSpecificity(parseSelectorList(selector));
}

function matchAttr(el: SelectorElement, attr: AttrSelector): boolean {
	if (!el.hasAttribute(attr.name)) return false;
	if (attr.operator === null) return true;

	let actual = el.getAttribute(attr.name) ?? '';
	let expected = attr.value ?? '';
	if (attr.caseInsensitive) {
		actual = actual.toLowerCase();
		expected = expected.toLowerCase();
	}

	switch (attr.operator) {
		case '=':
			return actual === expected;
		case '~=': {
			if (!expected || /\s/.test(expected)) return false;
			const parts = actual.trim().split(/\s+/);
			return parts.includes(expected);
		}
		case '|=':
			return actual === expected || actual.startsWith(`${expected}-`);
		case '^=':
			return expected.length > 0 && actual.startsWith(expected);
		case '$=':
			return expected.length > 0 && actual.endsWith(expected);
		case '*=':
			return expected.length > 0 && actual.includes(expected);
	}
}

function elementIndexFromStart(el: SelectorElement): number {
	let idx = 1;
	let prev = el.previousElementSibling;
	while (prev) {
		idx++;
		prev = prev.previousElementSibling;
	}
	return idx;
}

function elementIndexFromEnd(el: SelectorElement): number {
	let idx = 1;
	let next = el.nextElementSibling;
	while (next) {
		idx++;
		next = next.nextElementSibling;
	}
	return idx;
}

function isEmptyElement(el: SelectorElement): boolean {
	for (const child of el.childNodes) {
		if (child.nodeType === 1) return false;
		if (child.nodeType === 3 && (child.data?.length ?? 0) > 0) return false;
	}
	return true;
}

function matchPseudo(el: SelectorElement, pseudo: PseudoSelector): boolean {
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
			while (prev) {
				if (prev.localName === el.localName) return false;
				prev = prev.previousElementSibling;
			}
			return true;
		}
		case 'last-of-type': {
			if (el.parentNode === null) return false;
			let next = el.nextElementSibling;
			while (next) {
				if (next.localName === el.localName) return false;
				next = next.nextElementSibling;
			}
			return true;
		}
		case 'only-of-type': {
			if (el.parentNode === null) return false;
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
			return el.hasAttribute('disabled');
		case 'enabled':
			return !el.hasAttribute('disabled');
		case 'checked':
			return el.hasAttribute('checked');
		case 'nth-child':
			if (el.parentNode === null) return false;
			return matchesNth(elementIndexFromStart(el), pseudo.expr);
		case 'nth-last-child':
			if (el.parentNode === null) return false;
			return matchesNth(elementIndexFromEnd(el), pseudo.expr);
		case 'not':
			return !matchesParsedList(el, pseudo.selectors);
		case 'is':
		case 'where':
			return matchesParsedList(el, pseudo.selectors);
		case 'unknown':
			return false;
	}
}

export function matchCompound(
	el: SelectorElement,
	compound: CompoundSelector,
): boolean {
	if (compound.tag !== null && el.localName !== compound.tag) {
		return false;
	}
	for (let i = 0; i < compound.ids.length; i++) {
		if (el.id !== compound.ids[i]) return false;
	}
	for (let i = 0; i < compound.classes.length; i++) {
		if (!el.hasClass(compound.classes[i])) return false;
	}
	for (let i = 0; i < compound.attrs.length; i++) {
		if (!matchAttr(el, compound.attrs[i])) return false;
	}
	for (let i = 0; i < compound.pseudos.length; i++) {
		if (!matchPseudo(el, compound.pseudos[i])) return false;
	}
	return true;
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

function matchComplexFrom(
	el: SelectorElement,
	selector: ComplexSelector,
	index: number,
	failed: Map<SelectorElement, Set<number>> | null,
): boolean {
	if (failed?.get(el)?.has(index)) {
		return false;
	}
	if (!matchCompound(el, selector.compounds[index])) {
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
				matchComplexFrom(parent, selector, nextIndex, failed)
			) {
				return true;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
		case ' ': {
			let ancestor = el.parentElement;
			while (ancestor) {
				if (matchComplexFrom(ancestor, selector, nextIndex, failed)) {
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
				matchComplexFrom(prev, selector, nextIndex, failed)
			) {
				return true;
			}
			recordFailedMatch(failed, el, index);
			return false;
		}
		case '~': {
			let prev = el.previousElementSibling;
			while (prev) {
				if (matchComplexFrom(prev, selector, nextIndex, failed)) {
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
): boolean {
	const failed =
		selector.compounds.length > 2
			? new Map<SelectorElement, Set<number>>()
			: null;
	return matchComplexFrom(el, selector, 0, failed);
}

export function matchesParsedList(
	el: SelectorElement,
	selectors: ComplexSelector[],
): boolean {
	for (let i = 0; i < selectors.length; i++) {
		if (matchesComplex(el, selectors[i])) return true;
	}
	return false;
}

export function matchesSelector(
	el: SelectorElement,
	selector: string,
): boolean {
	const parsed = parseSelectorList(selector);
	return matchesParsedList(el, parsed);
}
