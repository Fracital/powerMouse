// CSS parser, strict per-viewport scoper, and offline cascade/computed style
// engine for Stomp VirtualDOM and <stomp-viewport>.

import { canonicalHttpSpan, fastCanonicalOrigin } from '../urlShape';
import {
	initScopedCssWasm,
	initScopedCssWasmAsync,
	isScopedCssWasmReady,
	scopeCssWithWasm,
	setScopedCssWasmEnabled,
} from './scopedCssWasm';
import {
	complexSpecificity,
	matchesComplex,
	parseSelectorList,
	type ComplexSelector,
	type Specificity,
} from './SelectorEngine';
import type { VirtualElement } from './VirtualDOM';

export {
	initScopedCssWasm,
	initScopedCssWasmAsync,
	isScopedCssWasmReady,
	setScopedCssWasmEnabled,
};

const FONT_CUSTOM_PROP_RE = /font/i;

export interface CSSDeclaration {
	property: string;
	value: string;
	important: boolean;
}

export interface CSSStyleRuleNode {
	type: 'style';
	selectorText: string;
	declarations: CSSDeclaration[];
	nestedRules?: CSSRuleNode[];
}

export interface CSSAtRuleNode {
	type: 'at-rule';
	name: string;
	prelude: string;
	block: CSSRuleNode[] | null;
	rawBlock: string | null;
	declarations: CSSDeclaration[] | null;
}

export type CSSRuleNode = CSSStyleRuleNode | CSSAtRuleNode;

export interface ScopeCSSOptions {
	instanceId: string;
	baseUrl?: string;
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
	/** Custom class name replacing `html` type selectors (default `'vdom-html'`). */
	htmlClass?: string;
	/** Custom class name replacing `body` type selectors (default `'vdom-body'`). */
	bodyClass?: string;
	/** Shared per-viewport `@keyframes` map across stylesheets. */
	sharedKeyframes?: Map<string, string>;
	/** Shared per-viewport `@font-face` map across stylesheets. */
	sharedFonts?: Map<string, string>;
	/** Namespace `--foo` custom properties to `--vdom-<safeId>-foo` (default `false`). */
	namespaceCustomProps?: boolean;
	/** Remap viewport units (`vw`/`vh`/`vmin`/`vmax`/`dvw`/`dvh`) to container query units (default `false`). */
	scopeViewportUnits?: boolean;
	/** Remap `rem` units to `calc(N * var(--vdom-rem, 16px))` and emit `--vdom-rem` for root `font-size` (default `true`). */
	scopeRemUnits?: boolean;
	/** Optional URL resolver used specifically for `@font-face` declarations (defaults to `resolveUrl`). */
	resolveFontUrl?: (rawUrl: string, baseUrl?: string) => string;
	/** Omit `@font-face` rules from `css` (still returned in `fontFacesCss`) for ShadowRoot hoisting (default `false`). */
	hoistFontFaces?: boolean;
	/** Omit `@property` rules from `css` (still returned in `propertiesCss`) for ShadowRoot hoisting (default `false`). */
	hoistProperties?: boolean;
	/** When provided, evaluates `@media` rules against this viewport environment (unwrapping matching blocks and omitting non-matching blocks). */
	mediaEnv?: MediaQueryEnv;
	/**
	 * Scope CSS for an inner component ShadowRoot (`attachShadow({ mode: 'open' })`):
	 * keeps `:host` / `::slotted` selectors intact and does not treat `:host`
	 * font-size as document `--vdom-rem`, while still namespacing custom
	 * properties with the viewport prefix, rewriting URLs/units, and evaluating `@media`.
	 */
	shadowRootMode?: boolean;
}

export interface ScopedCSSResult {
	css: string;
	fontFacesCss: string;
	propertiesCss: string;
	rules: CSSRuleNode[];
	imports: string[];
	keyframes: Map<string, string>;
	fonts: Map<string, string>;
	hasMediaRules: boolean;
}

export interface ViewportMediaEnv {
	width: number;
	height: number;
	colorScheme: 'light' | 'dark';
	mediaType: 'screen' | 'print';
}

export interface MediaQueryEnv extends ViewportMediaEnv {
	dpr?: number;
	devicePixelRatio?: number;
	reducedMotion?: 'no-preference' | 'reduce';
	forcedColors?: 'none' | 'active';
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	invertedColors?: 'none' | 'inverted';
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
	hover?: 'hover' | 'none';
	anyHover?: 'hover' | 'none';
	pointer?: 'fine' | 'coarse' | 'none';
	anyPointer?: 'fine' | 'coarse' | 'none';
}

export interface MatchedRule {
	sheetId: number;
	selectorText: string;
	specificity: Specificity;
	order: number;
	layerOrder?: number;
	declarations: CSSDeclaration[];
}

const DEFAULT_MEDIA_ENV: ViewportMediaEnv = {
	width: 1280,
	height: 720,
	colorScheme: 'light',
	mediaType: 'screen',
};

function isInheritedProperty(prop: string): boolean {
	switch (prop) {
		case 'color':
		case 'cursor':
		case 'direction':
		case 'font':
		case 'font-family':
		case 'font-size':
		case 'font-style':
		case 'font-variant':
		case 'font-weight':
		case 'letter-spacing':
		case 'line-height':
		case 'list-style':
		case 'list-style-type':
		case 'text-align':
		case 'text-indent':
		case 'text-transform':
		case 'visibility':
		case 'white-space':
		case 'word-spacing':
		case 'writing-mode':
			return true;
		default:
			return false;
	}
}

const CSS_INITIAL_VALUES: Readonly<Record<string, string>> = {
	direction: 'ltr',
	'writing-mode': 'horizontal-tb',
	position: 'static',
	visibility: 'visible',
	opacity: '1',
	overflow: 'visible',
	'overflow-x': 'visible',
	'overflow-y': 'visible',
	'box-sizing': 'content-box',
	'margin-top': '0px',
	'margin-right': '0px',
	'margin-bottom': '0px',
	'margin-left': '0px',
	'padding-top': '0px',
	'padding-right': '0px',
	'padding-bottom': '0px',
	'padding-left': '0px',
	'border-top-width': '0px',
	'border-right-width': '0px',
	'border-bottom-width': '0px',
	'border-left-width': '0px',
	'border-top-style': 'none',
	'border-right-style': 'none',
	'border-bottom-style': 'none',
	'border-left-style': 'none',
	top: 'auto',
	right: 'auto',
	bottom: 'auto',
	left: 'auto',
	width: 'auto',
	height: 'auto',
	'min-width': 'auto',
	'min-height': 'auto',
	'max-width': 'none',
	'max-height': 'none',
	'z-index': 'auto',
	transform: 'none',
	float: 'none',
	clear: 'none',
	'text-align': 'start',
	'pointer-events': 'auto',
};
Object.setPrototypeOf(CSS_INITIAL_VALUES, null);

function isBlockTag(tag: string): boolean {
	switch (tag) {
		case 'address':
		case 'article':
		case 'aside':
		case 'blockquote':
		case 'body':
		case 'div':
		case 'dl':
		case 'dt':
		case 'dd':
		case 'fieldset':
		case 'figcaption':
		case 'figure':
		case 'footer':
		case 'form':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
		case 'header':
		case 'hr':
		case 'html':
		case 'li':
		case 'main':
		case 'nav':
		case 'ol':
		case 'p':
		case 'pre':
		case 'section':
		case 'table':
		case 'ul':
			return true;
		default:
			return false;
	}
}

function isHiddenTag(tag: string): boolean {
	return (
		tag === 'base' ||
		tag === 'head' ||
		tag === 'link' ||
		tag === 'meta' ||
		tag === 'noscript' ||
		tag === 'script' ||
		tag === 'style' ||
		tag === 'template' ||
		tag === 'title'
	);
}

function isInlineBlockTag(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'input' ||
		tag === 'select' ||
		tag === 'textarea'
	);
}

function getDefaultDisplay(localName: string): string {
	switch (localName) {
		case 'div':
		case 'p':
		case 'section':
		case 'article':
		case 'header':
		case 'footer':
		case 'main':
		case 'nav':
		case 'aside':
		case 'ul':
		case 'ol':
		case 'li':
		case 'form':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
		case 'figure':
		case 'figcaption':
		case 'blockquote':
		case 'pre':
		case 'hr':
		case 'body':
		case 'html':
		case 'dl':
		case 'dt':
		case 'dd':
		case 'address':
		case 'fieldset':
			return 'block';
		case 'span':
		case 'a':
		case 'b':
		case 'i':
		case 'em':
		case 'strong':
		case 'label':
		case 'code':
		case 'small':
		case 'img':
		case 'svg':
		case 'br':
			return 'inline';
		case 'button':
		case 'input':
		case 'select':
		case 'textarea':
			return 'inline-block';
		case 'table':
			return 'table';
		case 'tr':
			return 'table-row';
		case 'td':
		case 'th':
			return 'table-cell';
		case 'base':
		case 'head':
		case 'link':
		case 'meta':
		case 'noscript':
		case 'script':
		case 'style':
		case 'template':
		case 'title':
			return 'none';
	}
	const tag = localName.toLowerCase();
	if (isHiddenTag(tag)) return 'none';
	if (tag === 'table') return 'table';
	if (tag === 'tr') return 'table-row';
	if (tag === 'td' || tag === 'th') return 'table-cell';
	if (isInlineBlockTag(tag)) return 'inline-block';
	if (isBlockTag(tag)) return 'block';
	return 'inline';
}

const CSS_ANIMATION_KEYWORDS = new Set([
	'none',
	'initial',
	'inherit',
	'unset',
	'revert',
	'normal',
	'reverse',
	'alternate',
	'alternate-reverse',
	'forwards',
	'backwards',
	'both',
	'running',
	'paused',
	'infinite',
	'linear',
	'ease',
	'ease-in',
	'ease-out',
	'ease-in-out',
	'step-start',
	'step-end',
]);

const URL_FUNC_RE = /(?:url|-webkit-image-set|image-set)\s*\(/i;
const URL_OR_ESC_RE = /\\|url\s*\(|image-set\s*\(/i;
const REMAP_HINT_RE = /:(?:root|defined|host-context\()|html|body/i;
const DEFINED_PSEUDO_HINT_RE = /:defined(?![a-z0-9_-])/i;
const VIEWPORT_UNIT_HINT_RE = /v[whmib]/i;
const REM_UNIT_HINT_RE = /rem/i;
function rootFontSizeKeywordPx(lower: string): string | undefined {
	switch (lower) {
		case 'xx-small':
			return '9px';
		case 'x-small':
			return '10px';
		case 'small':
			return '13px';
		case 'medium':
		case 'initial':
		case 'unset':
		case 'revert':
		case 'revert-layer':
			return '16px';
		case 'large':
			return '18px';
		case 'x-large':
			return '24px';
		case 'xx-large':
			return '32px';
		case 'xxx-large':
			return '48px';
		default:
			return undefined;
	}
}
const IMPORT_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/i;
const IMPORT_STR_RE = /^(?:"([^"]*)"|'([^']*)')/;
function escapeClosingStyle(css: string): string {
	let idx = css.indexOf('</');
	if (idx === -1) return css;
	const len = css.length;
	let out = '';
	let last = 0;
	while (idx !== -1 && idx + 7 <= len) {
		if (
			(css.charCodeAt(idx + 2) | 32) === 115 &&
			(css.charCodeAt(idx + 3) | 32) === 116 &&
			(css.charCodeAt(idx + 4) | 32) === 121 &&
			(css.charCodeAt(idx + 5) | 32) === 108 &&
			(css.charCodeAt(idx + 6) | 32) === 101
		) {
			out += css.slice(last, idx) + '<\\/style';
			last = idx + 7;
			idx = css.indexOf('</', last);
		} else {
			idx = css.indexOf('</', idx + 2);
		}
	}
	return last === 0 ? css : out + css.slice(last);
}

function isCssSpaceCode(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function isDefinedAt(s: string, i: number): boolean {
	return (
		(s.charCodeAt(i) | 32) === 100 &&
		(s.charCodeAt(i + 1) | 32) === 101 &&
		(s.charCodeAt(i + 2) | 32) === 102 &&
		(s.charCodeAt(i + 3) | 32) === 105 &&
		(s.charCodeAt(i + 4) | 32) === 110 &&
		(s.charCodeAt(i + 5) | 32) === 101 &&
		(s.charCodeAt(i + 6) | 32) === 100
	);
}

function isHexDigitCode(c: number): boolean {
	return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isAsciiAlphaCode(c: number): boolean {
	return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isIdentCharCode(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 45
	);
}

function isIdentOrColonCode(c: number): boolean {
	return isIdentCharCode(c) || c === 58;
}

function isAlnumOrUnderscoreCode(c: number): boolean {
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95
	);
}

function matchAsciiLower4(
	s: string,
	i: number,
	c0: number,
	c1: number,
	c2: number,
	c3: number,
): boolean {
	return (
		i + 4 <= s.length &&
		(s.charCodeAt(i) | 32) === c0 &&
		(s.charCodeAt(i + 1) | 32) === c1 &&
		(s.charCodeAt(i + 2) | 32) === c2 &&
		(s.charCodeAt(i + 3) | 32) === c3
	);
}

function decodeCssEscapes(input: string, decodeAll = false): string {
	if (input.indexOf('\\') < 0) return input;
	let out = '';
	let changed = false;
	const len = input.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = input.charCodeAt(i);
		if (!decodeAll) {
			if (quote !== 0) {
				if (c === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === quote) quote = 0;
				i++;
				continue;
			}
			if (c === 34 || c === 39) {
				quote = c;
				i++;
				continue;
			}
		}

		if (c === 92 && i + 1 < len) {
			const nextCode = input.charCodeAt(i + 1);
			if (isHexDigitCode(nextCode)) {
				let end = i + 2;
				let cp = nextCode <= 57 ? nextCode - 48 : (nextCode | 32) - 87;
				const limit = i + 7 < len ? i + 7 : len;
				while (end < limit) {
					const hc = input.charCodeAt(end);
					if (!isHexDigitCode(hc)) break;
					cp = (cp << 4) | (hc <= 57 ? hc - 48 : (hc | 32) - 87);
					end++;
				}
				let after = end;
				if (after < len) {
					const afterCode = input.charCodeAt(after);
					if (afterCode === 13 && input.charCodeAt(after + 1) === 10) {
						after += 2;
					} else if (isCssSpaceCode(afterCode)) {
						after += 1;
					}
				}
				const decoded =
					cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
						? '\uFFFD'
						: String.fromCodePoint(cp);
				if (
					decodeAll ||
					(decoded.length === 1 && isIdentOrColonCode(decoded.charCodeAt(0)))
				) {
					out += input.slice(lastCopy, i) + decoded;
					changed = true;
					lastCopy = after;
				}
				i = after;
				continue;
			}
			if (nextCode === 10 || nextCode === 13 || nextCode === 12) {
				const skip = nextCode === 13 && input.charCodeAt(i + 2) === 10 ? 3 : 2;
				if (decodeAll) {
					out += input.slice(lastCopy, i);
					changed = true;
					lastCopy = i + skip;
				}
				i += skip;
				continue;
			}
			if (decodeAll || isIdentCharCode(nextCode)) {
				out += input.slice(lastCopy, i) + input[i + 1];
				changed = true;
				lastCopy = i + 2;
			}
			i += 2;
			continue;
		}
		i++;
	}

	if (!changed) return input;
	return lastCopy < len ? out + input.slice(lastCopy) : out;
}

const STRIP_COMMENT_TOKEN_RE = /["'\\]|\/\*/g;

function stripComments(css: string): string {
	let first = css.indexOf('/*');
	if (first < 0) return css;
	const len = css.length;
	if (css.indexOf('"') < 0 && css.indexOf("'") < 0 && css.indexOf('\\') < 0) {
		let out = '';
		let lastCopy = 0;
		while (first >= 0) {
			if (first > lastCopy) out += css.slice(lastCopy, first);
			const end = css.indexOf('*/', first + 2);
			lastCopy = end < 0 ? len : end + 2;
			if (lastCopy >= len) return out;
			first = css.indexOf('/*', lastCopy);
		}
		return lastCopy < len ? out + css.slice(lastCopy) : out;
	}
	let out = '';
	let lastCopy = 0;
	let matchedComment = false;
	const re = STRIP_COMMENT_TOKEN_RE;
	re.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(css)) !== null) {
		const pos = m.index;
		const c = css.charCodeAt(pos);
		if (c === 92) {
			if (pos + 1 < len) re.lastIndex = pos + 2;
			continue;
		}
		if (c === 34 || c === 39) {
			const quoteChar = c === 34 ? '"' : "'";
			let q = css.indexOf(quoteChar, pos + 1);
			while (q >= 0) {
				let bs = 0;
				let k = q - 1;
				while (k > pos && css.charCodeAt(k) === 92) {
					bs++;
					k--;
				}
				if ((bs & 1) === 0) break;
				q = css.indexOf(quoteChar, q + 1);
			}
			if (q < 0) break;
			re.lastIndex = q + 1;
			continue;
		}
		// Match is '/*'
		matchedComment = true;
		if (pos > lastCopy) out += css.slice(lastCopy, pos);
		const end = css.indexOf('*/', pos + 2);
		lastCopy = end < 0 ? len : end + 2;
		if (lastCopy >= len) return out;
		re.lastIndex = lastCopy;
	}
	if (!matchedComment) return css;
	return lastCopy < len ? out + css.slice(lastCopy) : out;
}

function pushDeclaration(
	raw: string,
	start: number,
	end: number,
	firstColon: number,
	out: CSSDeclaration[],
): void {
	if (firstColon < start) return;
	let pStart = start;
	let pEnd = firstColon;
	while (pStart < pEnd && isCssSpaceCode(raw.charCodeAt(pStart))) pStart++;
	while (pEnd > pStart && isCssSpaceCode(raw.charCodeAt(pEnd - 1))) pEnd--;

	let vStart = firstColon + 1;
	let vEnd = end;
	while (vStart < vEnd && isCssSpaceCode(raw.charCodeAt(vStart))) vStart++;
	while (vEnd > vStart && isCssSpaceCode(raw.charCodeAt(vEnd - 1))) vEnd--;

	if (pEnd <= pStart) return;

	const isCustomProp =
		pEnd - pStart >= 2 &&
		raw.charCodeAt(pStart) === 45 &&
		raw.charCodeAt(pStart + 1) === 45;
	if (vEnd <= vStart) {
		// Preserve whitespace-only custom properties (e.g. LightningCSS
		// `--lightningcss-light: ;` / Tailwind `--tw-empty: ;` toggles).
		if (!isCustomProp) return;
		out.push({
			property: raw.slice(pStart, pEnd),
			value: ' ',
			important: false,
		});
		return;
	}

	const propRaw = raw.slice(pStart, pEnd);
	let property = propRaw;
	if (!isCustomProp) {
		for (let k = 0; k < propRaw.length; k++) {
			const ch = propRaw.charCodeAt(k);
			if (ch >= 65 && ch <= 90) {
				property = propRaw.toLowerCase();
				break;
			}
		}
	}

	let important = false;
	if (
		vEnd - vStart >= 10 &&
		(raw.charCodeAt(vEnd - 1) | 32) === 116 &&
		(raw.charCodeAt(vEnd - 2) | 32) === 110 &&
		(raw.charCodeAt(vEnd - 3) | 32) === 97 &&
		(raw.charCodeAt(vEnd - 4) | 32) === 116 &&
		(raw.charCodeAt(vEnd - 5) | 32) === 114 &&
		(raw.charCodeAt(vEnd - 6) | 32) === 111 &&
		(raw.charCodeAt(vEnd - 7) | 32) === 112 &&
		(raw.charCodeAt(vEnd - 8) | 32) === 109 &&
		(raw.charCodeAt(vEnd - 9) | 32) === 105
	) {
		let k = vEnd - 10;
		while (k >= vStart && isCssSpaceCode(raw.charCodeAt(k))) k--;
		if (k >= vStart && raw.charCodeAt(k) === 33) {
			important = true;
			vEnd = k;
			while (vEnd > vStart && isCssSpaceCode(raw.charCodeAt(vEnd - 1))) {
				vEnd--;
			}
		}
	}

	const finalValue =
		vEnd <= vStart && isCustomProp ? ' ' : raw.slice(vStart, vEnd);
	out.push({ property, value: finalValue, important });
}

function parseDeclarationsRange(
	raw: string,
	rangeStart: number,
	rangeEnd: number,
): CSSDeclaration[] {
	const out: CSSDeclaration[] = [];
	let start = rangeStart;
	let firstColon = -1;
	let quote = 0;
	let parens = 0;

	for (let i = rangeStart; i < rangeEnd; i++) {
		const c = raw.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92) {
				i++;
			} else if (c === quote) {
				quote = 0;
			} else if (c === 58 && firstColon < 0) {
				firstColon = i;
			}
			continue;
		}
		if (c === 92 && i + 1 < rangeEnd) {
			i++;
			continue;
		}
		if (c > 59) continue;
		if (c === 59) {
			if (parens === 0) {
				pushDeclaration(raw, start, i, firstColon, out);
				start = i + 1;
				firstColon = -1;
			}
		} else if (c === 58) {
			if (firstColon < 0) firstColon = i;
		} else if (c === 34 || c === 39) {
			quote = c;
		} else if (c === 40) {
			parens++;
		} else if (c === 41) {
			if (parens > 0) parens--;
		}
	}

	if (start < rangeEnd) {
		pushDeclaration(raw, start, rangeEnd, firstColon, out);
	}
	return out;
}

function isCustomPropPrefix(raw: string, start: number, end: number): boolean {
	let i = start;
	while (i < end && isCssSpaceCode(raw.charCodeAt(i))) i++;
	return (
		i + 1 < end && raw.charCodeAt(i) === 45 && raw.charCodeAt(i + 1) === 45
	);
}

function parseStyleBody(
	raw: string,
	openBraceIdx: number,
	out: CSSDeclaration[],
	outNested?: CSSRuleNode[],
): number {
	const len = raw.length;
	let start = openBraceIdx + 1;
	let firstColon = -1;
	let quote = 0;
	let parens = 0;
	let braceDepth = 1;

	for (let i = start; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92) {
				i++;
			} else if (c === quote) {
				quote = 0;
			} else if (c === 58 && firstColon < 0) {
				firstColon = i;
			}
			continue;
		}
		if (c === 125) {
			braceDepth--;
			if (braceDepth === 0) {
				if (start < i) {
					pushDeclaration(raw, start, i, firstColon, out);
				}
				return i;
			}
			continue;
		}
		if (c === 123) {
			// Handle CSS Nesting (nested style rules and nested conditional at-rules)
			// when at top level of the style block and not inside a custom property value.
			if (
				braceDepth === 1 &&
				parens === 0 &&
				outNested &&
				!(firstColon >= start && isCustomPropPrefix(raw, start, firstColon))
			) {
				let headStart = start;
				let headEnd = i;
				while (
					headStart < headEnd &&
					isCssSpaceCode(raw.charCodeAt(headStart))
				) {
					headStart++;
				}
				while (
					headEnd > headStart &&
					isCssSpaceCode(raw.charCodeAt(headEnd - 1))
				) {
					headEnd--;
				}
				if (headEnd > headStart && raw.charCodeAt(headStart) === 64) {
					let nameEnd = headStart + 1;
					while (
						nameEnd < headEnd &&
						isIdentCharCode(raw.charCodeAt(nameEnd))
					) {
						nameEnd++;
					}
					const rawAtName = raw.slice(headStart + 1, nameEnd);
					const atName = fastAtName(rawAtName);
					const prelude = raw.slice(nameEnd, headEnd).trim();
					if (
						atName === 'media' ||
						atName === 'supports' ||
						atName === 'layer' ||
						atName === 'container' ||
						atName === 'scope' ||
						atName === 'starting-style'
					) {
						const childDecls: CSSDeclaration[] = [];
						const childNested: CSSRuleNode[] = [];
						const closeIdx = parseStyleBody(raw, i, childDecls, childNested);
						outNested.push({
							type: 'at-rule',
							name: atName,
							prelude,
							block: childNested.length > 0 ? childNested : null,
							rawBlock: null,
							declarations: childDecls.length > 0 ? childDecls : null,
						});
						start = closeIdx + 1;
						firstColon = -1;
						i = closeIdx;
						continue;
					}
					const closeIdx = findMatchingBrace(raw, i);
					const inner = raw.slice(i + 1, closeIdx);
					outNested.push({
						type: 'at-rule',
						name: atName,
						prelude,
						block: null,
						rawBlock: inner.trim(),
						declarations: null,
					});
					start = closeIdx + 1;
					firstColon = -1;
					i = closeIdx;
					continue;
				}
				if (headEnd > headStart) {
					const childDecls: CSSDeclaration[] = [];
					const childNested: CSSRuleNode[] = [];
					const closeIdx = parseStyleBody(raw, i, childDecls, childNested);
					const childRule: CSSStyleRuleNode = {
						type: 'style',
						selectorText: raw.slice(headStart, headEnd),
						declarations: childDecls,
					};
					if (childNested.length > 0) childRule.nestedRules = childNested;
					outNested.push(childRule);
					start = closeIdx + 1;
					firstColon = -1;
					i = closeIdx;
					continue;
				}
			}
			braceDepth++;
			continue;
		}
		if (c === 92 && i + 1 < len) {
			i++;
			continue;
		}
		if (c > 59) continue;
		if (c === 59) {
			if (parens === 0 && braceDepth === 1) {
				pushDeclaration(raw, start, i, firstColon, out);
				start = i + 1;
				firstColon = -1;
			}
		} else if (c === 58) {
			if (firstColon < 0) firstColon = i;
		} else if (c === 34 || c === 39) {
			quote = c;
		} else if (c === 40) {
			parens++;
		} else if (c === 41) {
			if (parens > 0) parens--;
		}
	}

	if (start < len) {
		pushDeclaration(raw, start, len, firstColon, out);
	}
	return len;
}

export function parseDeclarations(raw: string): CSSDeclaration[] {
	const clean = raw.indexOf('/*') < 0 ? raw : stripComments(raw);
	return parseDeclarationsRange(clean, 0, clean.length);
}

function findMatchingBrace(
	input: string,
	openIdx: number,
	limit = input.length,
): number {
	let depth = 1;
	let quote = 0;
	for (let i = openIdx + 1; i < limit; i++) {
		const c = input.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92) i++;
			else if (c === quote) quote = 0;
			continue;
		}
		if (c === 92 && i + 1 < limit) {
			i++;
			continue;
		}
		if (c === 34 || c === 39) quote = c;
		else if (c === 123) depth++;
		else if (c === 125) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return limit;
}

function parseStylesheetClean(clean: string): CSSRuleNode[] {
	const rules: CSSRuleNode[] = [];
	const len = clean.length;
	let pos = 0;

	while (pos < len) {
		while (pos < len && isCssSpaceCode(clean.charCodeAt(pos))) pos++;
		if (pos >= len) break;

		if (clean.charCodeAt(pos) === 64) {
			let i = pos + 1;
			let hasUpper = false;
			while (i < len) {
				const ic = clean.charCodeAt(i);
				if (!isIdentCharCode(ic)) break;
				if (ic >= 65 && ic <= 90) hasUpper = true;
				i++;
			}
			const rawName = clean.slice(pos + 1, i);
			const name = hasUpper ? rawName.toLowerCase() : rawName;
			let quote = 0;
			let j = i;
			while (j < len) {
				const c = clean.charCodeAt(j);
				if (quote !== 0) {
					if (c === 92) j++;
					else if (c === quote) quote = 0;
					j++;
					continue;
				}
				if (c === 92 && j + 1 < len) {
					j += 2;
					continue;
				}
				if (c === 34 || c === 39) {
					quote = c;
				} else if (c === 59 || c === 123) {
					break;
				}
				j++;
			}

			const prelude = clean.slice(i, j).trim();
			if (j >= len || clean.charCodeAt(j) === 59) {
				rules.push({
					type: 'at-rule',
					name,
					prelude,
					block: null,
					rawBlock: null,
					declarations: null,
				});
				pos = j + 1;
				continue;
			}

			if (name === 'scope') {
				const childDecls: CSSDeclaration[] = [];
				const childNested: CSSRuleNode[] = [];
				const closeIdx = parseStyleBody(clean, j, childDecls, childNested);
				pos = closeIdx + 1;
				rules.push({
					type: 'at-rule',
					name,
					prelude,
					block:
						childNested.length > 0 || childDecls.length === 0
							? childNested
							: null,
					rawBlock: null,
					declarations: childDecls.length > 0 ? childDecls : null,
				});
				continue;
			}

			const closeIdx = findMatchingBrace(clean, j);
			const inner = clean.slice(j + 1, closeIdx);
			pos = closeIdx + 1;

			if (
				name === 'media' ||
				name === 'supports' ||
				name === 'layer' ||
				name === 'container' ||
				name === 'starting-style'
			) {
				rules.push({
					type: 'at-rule',
					name,
					prelude,
					block: parseStylesheetClean(inner),
					rawBlock: null,
					declarations: null,
				});
			} else if (name === 'font-face' || name === 'page') {
				rules.push({
					type: 'at-rule',
					name,
					prelude,
					block: null,
					rawBlock: null,
					declarations: parseDeclarationsRange(clean, j + 1, closeIdx),
				});
			} else {
				rules.push({
					type: 'at-rule',
					name,
					prelude,
					block: null,
					rawBlock: inner.trim(),
					declarations: null,
				});
			}
			continue;
		}

		// Standard style rule: selector { declarations }
		let j = pos;
		let quote = 0;
		while (j < len) {
			const c = clean.charCodeAt(j);
			if (quote !== 0) {
				if (c === 92) j++;
				else if (c === quote) quote = 0;
				j++;
				continue;
			}
			if (c === 92 && j + 1 < len) {
				j += 2;
				continue;
			}
			if (c === 34 || c === 39) quote = c;
			else if (c === 123) break;
			j++;
		}
		if (j >= len) break;

		const selStart = pos;
		let selEnd = j;
		while (selEnd > selStart && isCssSpaceCode(clean.charCodeAt(selEnd - 1))) {
			selEnd--;
		}

		if (selEnd > selStart) {
			const declarations: CSSDeclaration[] = [];
			const nestedRules: CSSRuleNode[] = [];
			const closeIdx = parseStyleBody(clean, j, declarations, nestedRules);
			pos = closeIdx + 1;
			const ruleNode: CSSStyleRuleNode = {
				type: 'style',
				selectorText: clean.slice(selStart, selEnd),
				declarations,
			};
			if (nestedRules.length > 0) ruleNode.nestedRules = nestedRules;
			rules.push(ruleNode);
		} else {
			pos = findMatchingBrace(clean, j) + 1;
		}
	}

	return rules;
}

export function parseStylesheet(css: string): CSSRuleNode[] {
	return parseStylesheetClean(decodeCssEscapes(stripComments(css), false));
}

const SAFE_CSS_DATA_RE =
	/^data:(?:,|(?:image\/(?:png|jpeg|jpg|gif|webp|bmp|ico|x-icon|avif|svg\+xml)|font\/[a-z0-9.+-]+|application\/(?:font-woff2?|vnd\.ms-fontobject|x-font-(?:ttf|woff|opentype)))[;,])/i;

function stripAsciiControlAndSpace(input: string): string {
	const len = input.length;
	let firstControl = -1;
	for (let i = 0; i < len; i++) {
		if (input.charCodeAt(i) <= 0x20) {
			firstControl = i;
			break;
		}
	}
	if (firstControl === -1) return input;
	let out = firstControl > 0 ? input.slice(0, firstControl) : '';
	let start = firstControl + 1;
	for (let i = start; i < len; i++) {
		if (input.charCodeAt(i) <= 0x20) {
			if (i > start) out += input.slice(start, i);
			start = i + 1;
		}
	}
	if (start < len) out += input.slice(start);
	return out;
}

function isUnsafeCssUrl(rawUrl: string): boolean {
	if (rawUrl.indexOf(':') < 0 && rawUrl.indexOf('\\') < 0) return false;
	const decoded = decodeCssEscapes(rawUrl, true);
	if (decoded.indexOf(':') < 0) return false;
	let first = 0;
	const dLen = decoded.length;
	while (first < dLen && decoded.charCodeAt(first) <= 32) {
		first++;
	}
	if (first >= dLen) return false;
	const c0 = decoded.charCodeAt(first) | 32;
	if (c0 !== 106 && c0 !== 118 && c0 !== 108 && c0 !== 109 && c0 !== 100) {
		return false;
	}
	const compact = stripAsciiControlAndSpace(
		first > 0 ? decoded.slice(first) : decoded,
	).toLowerCase();
	if (
		compact.startsWith('javascript:') ||
		compact.startsWith('vbscript:') ||
		compact.startsWith('livescript:') ||
		compact.startsWith('mocha:')
	) {
		return true;
	}
	if (compact.startsWith('data:')) {
		return !SAFE_CSS_DATA_RE.test(compact);
	}
	return false;
}

const IMAGE_SET_HINT_RE = /image-set/i;

function isSimpleRootRelative(path: string): boolean {
	const len = path.length;
	if (len === 0 || path.charCodeAt(0) !== 47) return false;
	if (len > 1 && path.charCodeAt(1) === 47) return false;
	for (let i = 0; i < len; i++) {
		const c = path.charCodeAt(i);
		if (c <= 32 || c === 92 || c === 35 || c >= 127) return false;
		if (c === 47 && i + 1 < len && path.charCodeAt(i + 1) === 46) return false;
	}
	return true;
}

function isCanonicalHttpUrl(url: string): boolean {
	const span = canonicalHttpSpan(url);
	if (!span) return false;
	const i = span & 0xfffff;
	const len = url.length;
	if (i >= len || url.charCodeAt(i) !== 47) return false;
	for (let j = i; j < len; j++) {
		const c = url.charCodeAt(j);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return false;
		}
		if (c === 35) {
			for (let k = j + 1; k < len; k++) {
				const f = url.charCodeAt(k);
				if (
					f <= 32 ||
					f >= 127 ||
					f === 34 ||
					f === 39 ||
					f === 60 ||
					f === 62 ||
					f === 96
				) {
					return false;
				}
			}
			return true;
		}
		if (c === 46 && url.charCodeAt(j - 1) === 47) {
			const next = j + 1 < len ? url.charCodeAt(j + 1) : 0;
			if (next === 0 || next === 47 || next === 63 || next === 35) return false;
			if (next === 46) {
				const after = j + 2 < len ? url.charCodeAt(j + 2) : 0;
				if (after === 0 || after === 47 || after === 63 || after === 35) {
					return false;
				}
			}
		}
	}
	return true;
}

function isSafeRelativeTail(s: string, start: number): boolean {
	for (let i = start; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 34 ||
			c === 37 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 92 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return false;
		}
	}
	return true;
}

function fastHttpBaseDir(base: string, origin: string): string | null {
	const oLen = origin.length;
	const bLen = base.length;
	if (oLen === bLen) return `${origin}/`;
	const c0 = base.charCodeAt(oLen);
	if (c0 === 63 || c0 === 35) return `${origin}/`;
	if (c0 !== 47) return null;
	let lastSlash = oLen;
	for (let i = oLen + 1; i < bLen; i++) {
		const c = base.charCodeAt(i);
		if (c === 63 || c === 35) break;
		if (c <= 32 || c >= 127 || c === 92 || c === 37) return null;
		if (c === 47) {
			if (i + 1 < bLen && base.charCodeAt(i + 1) === 46) return null;
			lastSlash = i;
		}
	}
	return base.slice(0, lastSlash + 1);
}

function isSimpleRelativeCssUrl(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	const c0 = s.charCodeAt(0);
	if (c0 === 47 || c0 === 46 || c0 === 63 || c0 === 35) return false;
	for (let i = 0; i < len; i++) {
		const c = s.charCodeAt(i);
		if (
			c <= 32 ||
			c >= 127 ||
			c === 58 ||
			c === 92 ||
			c === 37 ||
			c === 34 ||
			c === 39 ||
			c === 60 ||
			c === 62 ||
			c === 96 ||
			c === 123 ||
			c === 125
		) {
			return false;
		}
		if (c === 63 || c === 35) {
			return isSafeRelativeTail(s, i + 1);
		}
		if (c === 47 && i + 1 < len && s.charCodeAt(i + 1) === 46) return false;
	}
	return true;
}

function isHttpOrHttps(s: string): boolean {
	if (s.length < 7 || s.charCodeAt(0) !== 104) return false;
	if (
		s.charCodeAt(1) !== 116 ||
		s.charCodeAt(2) !== 116 ||
		s.charCodeAt(3) !== 112
	)
		return false;
	const c4 = s.charCodeAt(4);
	if (c4 === 115) {
		return (
			s.length >= 8 &&
			s.charCodeAt(5) === 58 &&
			s.charCodeAt(6) === 47 &&
			s.charCodeAt(7) === 47
		);
	}
	return c4 === 58 && s.charCodeAt(5) === 47 && s.charCodeAt(6) === 47;
}

function isDataOrBlob(s: string): boolean {
	if (s.length < 5 || s.charCodeAt(4) !== 58) return false;
	const c0 = s.charCodeAt(0);
	if (c0 === 100) {
		return (
			s.charCodeAt(1) === 97 &&
			s.charCodeAt(2) === 116 &&
			s.charCodeAt(3) === 97
		);
	}
	return (
		c0 === 98 &&
		s.charCodeAt(1) === 108 &&
		s.charCodeAt(2) === 111 &&
		s.charCodeAt(3) === 98
	);
}

function defaultResolveUrl(rawUrl: string, baseUrl?: string): string {
	const trimmed =
		rawUrl.indexOf('\\') >= 0
			? decodeCssEscapes(rawUrl, true).trim()
			: rawUrl.trim();
	if (!trimmed) return trimmed;
	const c0 = trimmed.charCodeAt(0);
	if (c0 === 35) return trimmed;
	if (isHttpOrHttps(trimmed)) {
		return trimmed;
	}
	if (isUnsafeCssUrl(trimmed)) return 'data:,';
	if (isDataOrBlob(trimmed)) {
		return trimmed;
	}
	if (!baseUrl) return trimmed;
	if (c0 === 47) {
		if (isSimpleRootRelative(trimmed)) {
			const origin = fastCanonicalOrigin(baseUrl);
			if (origin !== null) return origin + trimmed;
		}
	} else if (c0 === 104 && isCanonicalHttpUrl(trimmed)) {
		return trimmed;
	} else if (isSimpleRelativeCssUrl(trimmed)) {
		const origin = fastCanonicalOrigin(baseUrl);
		if (origin !== null) {
			const baseDir = fastHttpBaseDir(baseUrl, origin);
			if (baseDir !== null) return baseDir + trimmed;
		}
	}
	try {
		const resolved = new URL(trimmed, baseUrl).href;
		if (isHttpOrHttps(resolved)) {
			return resolved;
		}
		return isUnsafeCssUrl(resolved) ? 'data:,' : resolved;
	} catch {
		return trimmed;
	}
}

function matchImageSetOpen(input: string, i: number): number {
	if (i > 0 && isIdentCharCode(input.charCodeAt(i - 1))) return -1;
	const len = input.length;
	const c = input.charCodeAt(i);
	if (
		(c | 32) === 105 &&
		i + 10 <= len &&
		(input.charCodeAt(i + 1) | 32) === 109 &&
		(input.charCodeAt(i + 2) | 32) === 97 &&
		(input.charCodeAt(i + 3) | 32) === 103 &&
		(input.charCodeAt(i + 4) | 32) === 101 &&
		input.charCodeAt(i + 5) === 45 &&
		(input.charCodeAt(i + 6) | 32) === 115 &&
		(input.charCodeAt(i + 7) | 32) === 101 &&
		(input.charCodeAt(i + 8) | 32) === 116 &&
		input.charCodeAt(i + 9) === 40
	) {
		return i + 10;
	}
	if (
		c === 45 &&
		i + 18 <= len &&
		(input.charCodeAt(i + 1) | 32) === 119 &&
		(input.charCodeAt(i + 2) | 32) === 101 &&
		(input.charCodeAt(i + 3) | 32) === 98 &&
		(input.charCodeAt(i + 4) | 32) === 107 &&
		(input.charCodeAt(i + 5) | 32) === 105 &&
		(input.charCodeAt(i + 6) | 32) === 116 &&
		input.charCodeAt(i + 7) === 45 &&
		(input.charCodeAt(i + 8) | 32) === 105 &&
		(input.charCodeAt(i + 9) | 32) === 109 &&
		(input.charCodeAt(i + 10) | 32) === 97 &&
		(input.charCodeAt(i + 11) | 32) === 103 &&
		(input.charCodeAt(i + 12) | 32) === 101 &&
		input.charCodeAt(i + 13) === 45 &&
		(input.charCodeAt(i + 14) | 32) === 115 &&
		(input.charCodeAt(i + 15) | 32) === 101 &&
		(input.charCodeAt(i + 16) | 32) === 116 &&
		input.charCodeAt(i + 17) === 40
	) {
		return i + 18;
	}
	return -1;
}

const IMPORTANT_TAIL_RE = /!\s*important$/i;

const CSS_WS_CHAR_RE = /\s/;

function isCssWsAt(str: string, idx: number): boolean {
	const c = str.charCodeAt(idx);
	return (
		c === 32 ||
		(c >= 9 && c <= 13) ||
		(c > 127 && CSS_WS_CHAR_RE.test(str[idx]))
	);
}

function splitClassTokens(raw: string | null): string[] | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const len = trimmed.length;
	let i = 0;
	while (i < len && !isCssWsAt(trimmed, i)) i++;
	if (i === len) return [trimmed];
	const out = [trimmed.slice(0, i)];
	while (i < len) {
		while (i < len && isCssWsAt(trimmed, i)) i++;
		if (i >= len) break;
		const start = i;
		while (i < len && !isCssWsAt(trimmed, i)) i++;
		out.push(trimmed.slice(start, i));
	}
	return out;
}

function resolveCssUrlToken(
	raw: string,
	baseUrl: string | undefined,
	resolver: (rawUrl: string, baseUrl?: string) => string,
): string {
	const resolved = isUnsafeCssUrl(raw) ? 'data:,' : resolver(raw, baseUrl);
	const safeResolved = isUnsafeCssUrl(resolved) ? 'data:,' : resolved;
	let dq = safeResolved.indexOf('"');
	if (dq === -1) return safeResolved;
	let out = '';
	let last = 0;
	while (dq !== -1) {
		out += safeResolved.slice(last, dq) + '\\"';
		last = dq + 1;
		dq = safeResolved.indexOf('"', last);
	}
	return out + safeResolved.slice(last);
}

function rewriteImageSetBody(
	body: string,
	baseUrl: string | undefined,
	resolver: (rawUrl: string, baseUrl?: string) => string,
): string {
	let out = '';
	const len = body.length;
	let lastCopy = 0;
	let i = 0;
	let depth = 0;

	while (i < len) {
		const c = body.charCodeAt(i);
		if (c === 34 || c === 39) {
			const strStart = i + 1;
			let j = strStart;
			while (j < len) {
				const qc = body.charCodeAt(j);
				if (qc === 92 && j + 1 < len) {
					j += 2;
					continue;
				}
				if (qc === c) break;
				j++;
			}
			const endIdx = j < len && body.charCodeAt(j) === c ? j + 1 : j;
			if (depth === 0) {
				const raw = body.slice(strStart, j);
				const escaped = resolveCssUrlToken(raw, baseUrl, resolver);
				out += body.slice(lastCopy, i) + `"${escaped}"`;
				lastCopy = endIdx;
			}
			i = endIdx;
			continue;
		}
		if (
			(c | 32) === 117 &&
			i + 3 < len &&
			(body.charCodeAt(i + 1) | 32) === 114 &&
			(body.charCodeAt(i + 2) | 32) === 108 &&
			body.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(body.charCodeAt(i - 1)))
		) {
			const end = findUrlFuncEnd(body, i, len);
			if (end) {
				const escaped = resolveCssUrlToken(end.raw, baseUrl, resolver);
				out += body.slice(lastCopy, i) + `url("${escaped}")`;
				lastCopy = end.endIdx;
				i = end.endIdx;
				continue;
			}
		}
		if (c === 40) {
			depth++;
		} else if (c === 41 && depth > 0) {
			depth--;
		}
		i++;
	}

	if (lastCopy === 0) return body;
	return lastCopy < len ? out + body.slice(lastCopy) : out;
}

function findUrlFuncEnd(
	normalized: string,
	i: number,
	len: number,
): { raw: string; endIdx: number } | null {
	let j = i + 4;
	while (j < len && isCssSpaceCode(normalized.charCodeAt(j))) j++;
	let raw: string;
	let endIdx = -1;
	const qCode = j < len ? normalized.charCodeAt(j) : 0;
	if (qCode === 34 || qCode === 39) {
		const strStart = j + 1;
		j++;
		while (j < len) {
			const qc = normalized.charCodeAt(j);
			if (qc === 92 && j + 1 < len) {
				j += 2;
				continue;
			}
			if (qc === qCode) break;
			j++;
		}
		raw = normalized.slice(strStart, j);
		if (j < len && normalized.charCodeAt(j) === qCode) j++;
		while (j < len && isCssSpaceCode(normalized.charCodeAt(j))) j++;
		if (j < len && normalized.charCodeAt(j) === 41) {
			endIdx = j + 1;
		}
	} else {
		const rawStart = j;
		let depth = 0;
		while (j < len) {
			const uc = normalized.charCodeAt(j);
			if (uc === 92 && j + 1 < len) {
				j += 2;
				continue;
			}
			if (uc === 40) {
				depth++;
			} else if (uc === 41) {
				if (depth === 0) {
					endIdx = j + 1;
					break;
				}
				depth--;
			}
			j++;
		}
		raw = normalized.slice(rawStart, j).trim();
	}
	if (endIdx === -1) return null;
	return { raw, endIdx };
}

export function rewriteCssUrls(
	value: string,
	baseUrl?: string,
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string,
): string {
	const normalized =
		value.indexOf('\\') < 0 ? value : decodeCssEscapes(value, false);
	if (normalized.indexOf('(') < 0 || !URL_FUNC_RE.test(normalized)) {
		return normalized;
	}
	const resolver = resolveUrl ?? defaultResolveUrl;
	const hasImageSet = IMAGE_SET_HINT_RE.test(normalized);
	let out = '';
	const len = normalized.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = normalized.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (hasImageSet && ((c | 32) === 105 || c === 45)) {
			const imgSetStart = matchImageSetOpen(normalized, i);
			if (imgSetStart > 0) {
				let j = imgSetStart;
				let depth = 1;
				let innerQuote = 0;
				while (j < len && depth > 0) {
					const ic = normalized.charCodeAt(j);
					if (innerQuote !== 0) {
						if (ic === 92 && j + 1 < len) {
							j += 2;
							continue;
						}
						if (ic === innerQuote) innerQuote = 0;
					} else if (ic === 34 || ic === 39) {
						innerQuote = ic;
					} else if (ic === 40) {
						depth++;
					} else if (ic === 41) {
						depth--;
						if (depth === 0) break;
					}
					j++;
				}
				if (depth === 0) {
					const inner = normalized.slice(imgSetStart, j);
					const rewritten = rewriteImageSetBody(inner, baseUrl, resolver);
					out += `${normalized.slice(lastCopy, imgSetStart)}${rewritten})`;
					lastCopy = j + 1;
					i = j + 1;
					continue;
				}
			}
		}
		if (
			(c | 32) === 117 &&
			i + 3 < len &&
			(normalized.charCodeAt(i + 1) | 32) === 114 &&
			(normalized.charCodeAt(i + 2) | 32) === 108 &&
			normalized.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(normalized.charCodeAt(i - 1)))
		) {
			const end = findUrlFuncEnd(normalized, i, len);
			if (end) {
				const escaped = resolveCssUrlToken(end.raw, baseUrl, resolver);
				out += `${normalized.slice(lastCopy, i)}url("${escaped}")`;
				lastCopy = end.endIdx;
				i = end.endIdx;
				continue;
			}
		}
		i++;
	}

	if (lastCopy === 0) return normalized;
	return lastCopy < len ? out + normalized.slice(lastCopy) : out;
}

/**
 * Rewrites `:not(:defined)` and `:defined` pseudo-classes so guest custom
 * elements upgraded in the worker (marked with `data-vdom-defined` on the host
 * element, since host `window.customElements` never defines guest tags) match
 * `:defined` and stop matching `:not(:defined)`.
 */
function rewriteDefinedPseudo(selectorText: string): string {
	if (!DEFINED_PSEUDO_HINT_RE.test(selectorText)) return selectorText;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;
	const len = selectorText.length;
	let quote = 0;
	let attrDepth = 0;

	while (i < len) {
		const c = selectorText.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 92 && i + 1 < len) {
			i += 2;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 91) {
			attrDepth++;
			i++;
			continue;
		}
		if (c === 93) {
			if (attrDepth > 0) attrDepth--;
			i++;
			continue;
		}
		if (attrDepth > 0) {
			i++;
			continue;
		}

		const prevCode = i > 0 ? selectorText.charCodeAt(i - 1) : 0;
		if (c === 58 && prevCode !== 58) {
			// Match `:not( :defined )`
			if (
				i + 5 <= len &&
				(selectorText.charCodeAt(i + 1) | 32) === 110 &&
				(selectorText.charCodeAt(i + 2) | 32) === 111 &&
				(selectorText.charCodeAt(i + 3) | 32) === 116 &&
				selectorText.charCodeAt(i + 4) === 40
			) {
				let j = i + 5;
				while (j < len && isCssSpaceCode(selectorText.charCodeAt(j))) j++;
				if (
					j + 8 <= len &&
					selectorText.charCodeAt(j) === 58 &&
					isDefinedAt(selectorText, j + 1)
				) {
					let k = j + 8;
					while (k < len && isCssSpaceCode(selectorText.charCodeAt(k))) k++;
					if (k < len && selectorText.charCodeAt(k) === 41) {
						parts.push(
							selectorText.slice(lastCopy, i),
							':not(:defined):not([data-vdom-defined])',
						);
						lastCopy = k + 1;
						i = k + 1;
						continue;
					}
				}
			}
			// Match standalone `:defined`
			if (i + 8 <= len && isDefinedAt(selectorText, i + 1)) {
				const nextCode = i + 8 < len ? selectorText.charCodeAt(i + 8) : 0;
				if (!isIdentCharCode(nextCode)) {
					parts.push(
						selectorText.slice(lastCopy, i),
						':is(:defined, [data-vdom-defined])',
					);
					lastCopy = i + 8;
					i += 8;
					continue;
				}
			}
		}
		i++;
	}

	if (parts.length === 0) return selectorText;
	let out = parts[0];
	for (let k = 1; k < parts.length; k++) out += parts[k];
	if (lastCopy < len) out += selectorText.slice(lastCopy);
	return out;
}

/**
 * Remaps `:root`, `html`, and `body` selectors to `.vdom-html` and
 * `.vdom-body` without corrupting class names, IDs, or attribute selectors,
 * neutralizes `:host-context(...)` so guest CSS cannot probe host ancestors,
 * and rewrites `:defined` / `:not(:defined)` for worker-upgraded custom elements.
 */
export function remapRootSelector(
	selectorText: string,
	htmlClass = 'vdom-html',
	bodyClass = 'vdom-body',
): string {
	const input = decodeCssEscapes(selectorText, false);
	if (!REMAP_HINT_RE.test(input)) return input;
	const htmlSel = `.${htmlClass}`;
	const htmlTypeSel = `div:where(.${htmlClass})`;
	const bodyTypeSel = `div:where(.${bodyClass})`;
	let out = '';
	let changed = false;
	let lastCopy = 0;
	let i = 0;
	const len = input.length;
	let quote = 0;
	let attrDepth = 0;
	let parenDepth = 0;

	while (i < len) {
		const c = input.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 92 && i + 1 < len) {
			i += 2;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 91) {
			attrDepth++;
			i++;
			continue;
		}
		if (c === 93) {
			if (attrDepth > 0) attrDepth--;
			i++;
			continue;
		}
		if (attrDepth > 0) {
			i++;
			continue;
		}
		if (c === 40) {
			parenDepth++;
			i++;
			continue;
		}
		if (c === 41) {
			if (parenDepth > 0) parenDepth--;
			i++;
			continue;
		}

		const prevCode = i > 0 ? input.charCodeAt(i - 1) : 0;

		if (c === 58 && prevCode !== 58) {
			// Neutralize `:host-context(...)` so guest CSS cannot probe host document ancestors.
			if (
				i + 14 <= len &&
				matchAsciiLower4(input, i + 1, 104, 111, 115, 116) &&
				input.charCodeAt(i + 5) === 45 &&
				matchAsciiLower4(input, i + 6, 99, 111, 110, 116) &&
				(input.charCodeAt(i + 10) | 32) === 101 &&
				(input.charCodeAt(i + 11) | 32) === 120 &&
				(input.charCodeAt(i + 12) | 32) === 116 &&
				input.charCodeAt(i + 13) === 40
			) {
				let j = i + 14;
				let depth = 1;
				let innerQuote = 0;
				while (j < len && depth > 0) {
					const ic = input.charCodeAt(j);
					if (innerQuote !== 0) {
						if (ic === 92 && j + 1 < len) {
							j += 2;
							continue;
						}
						if (ic === innerQuote) innerQuote = 0;
					} else if (ic === 34 || ic === 39) {
						innerQuote = ic;
					} else if (ic === 40) {
						depth++;
					} else if (ic === 41) {
						depth--;
					}
					j++;
				}
				out += input.slice(lastCopy, i) + ':not(*)';
				changed = true;
				lastCopy = j;
				i = j;
				continue;
			}

			// Match `:root` pseudo-class (not `::root`). Inside functional
			// pseudo-classes (`:is(:root)`, `:where(:root)`), compound selectors
			// (`:root.dark`, `:root[dir]`), or direct child combinators
			// (`:root > body`), map to `.vdom-html` so Chromium matches cleanly.
			// If preceded by a combinator (`* :root`, `div > :root`, etc.), `:root`
			// can never match in a real browser, so neutralize it to `:not(*)`.
			if (matchAsciiLower4(input, i + 1, 114, 111, 111, 116)) {
				const nextCode = i + 5 < len ? input.charCodeAt(i + 5) : 0;
				if (!isIdentCharCode(nextCode)) {
					let kPrev = i - 1;
					while (kPrev >= 0 && isCssSpaceCode(input.charCodeAt(kPrev))) {
						kPrev--;
					}
					const nonSpacePrev = kPrev >= 0 ? input.charCodeAt(kPrev) : 0;
					const isPrecededByOfKw =
						kPrev >= 1 &&
						(input.charCodeAt(kPrev) | 32) === 102 &&
						(input.charCodeAt(kPrev - 1) | 32) === 111 &&
						(kPrev === 1 ||
							isCssSpaceCode(input.charCodeAt(kPrev - 2)) ||
							input.charCodeAt(kPrev - 2) === 40);
					const precededByCombinator =
						nonSpacePrev !== 0 &&
						nonSpacePrev !== 44 &&
						nonSpacePrev !== 40 &&
						!isPrecededByOfKw &&
						(isCssSpaceCode(prevCode) ||
							prevCode === 62 ||
							prevCode === 43 ||
							prevCode === 126);
					if (precededByCombinator) {
						out += input.slice(lastCopy, i) + ':not(*)';
						changed = true;
						lastCopy = i + 5;
						i += 5;
						continue;
					}
					out += input.slice(lastCopy, i) + htmlSel;
					changed = true;
					lastCopy = i + 5;
					i += 5;
					continue;
				}
			}
		}

		// Match type selectors `html` and `body` (with optional `*|` universal namespace prefix).
		const lower = c | 32;
		if (lower === 104 || lower === 98) {
			const hasUniversalNs =
				i >= 2 &&
				input.charCodeAt(i - 1) === 124 &&
				input.charCodeAt(i - 2) === 42;
			const replaceStart = hasUniversalNs ? i - 2 : i;
			const boundaryPrev =
				replaceStart > 0 ? input.charCodeAt(replaceStart - 1) : 0;
			if (
				boundaryPrev === 0 ||
				isCssSpaceCode(boundaryPrev) ||
				boundaryPrev === 44 ||
				boundaryPrev === 62 ||
				boundaryPrev === 43 ||
				boundaryPrev === 126 ||
				boundaryPrev === 40
			) {
				const isHtml =
					lower === 104 && matchAsciiLower4(input, i, 104, 116, 109, 108);
				const isBody =
					!isHtml &&
					lower === 98 &&
					matchAsciiLower4(input, i, 98, 111, 100, 121);
				if (isHtml || isBody) {
					const afterCode = i + 4 < len ? input.charCodeAt(i + 4) : 0;
					if (afterCode !== 124 && !isIdentCharCode(afterCode)) {
						// In a real browser `<html>` is the document root and has no parent or
						// previous sibling element. IE6/IE7 CSS hacks like `* html .goog-inline-block`
						// or `:first-child+html .goog-inline-block` NEVER match in modern browsers,
						// but would falsely match `<div class="vdom-html">` inside `.stomp-root`
						// unless neutralized to `:not(*)`.
						let replacement = isHtml ? htmlTypeSel : bodyTypeSel;
						if (isHtml) {
							let kPrev = replaceStart - 1;
							while (kPrev >= 0 && isCssSpaceCode(input.charCodeAt(kPrev))) {
								kPrev--;
							}
							const nonSpacePrev = kPrev >= 0 ? input.charCodeAt(kPrev) : 0;
							const isPrecededByOfKw =
								kPrev >= 1 &&
								(input.charCodeAt(kPrev) | 32) === 102 &&
								(input.charCodeAt(kPrev - 1) | 32) === 111 &&
								(kPrev === 1 ||
									isCssSpaceCode(input.charCodeAt(kPrev - 2)) ||
									input.charCodeAt(kPrev - 2) === 40);
							if (
								nonSpacePrev !== 0 &&
								nonSpacePrev !== 44 &&
								nonSpacePrev !== 40 &&
								!isPrecededByOfKw
							) {
								replacement = ':not(*)';
							}
						}
						out += input.slice(lastCopy, replaceStart) + replacement;
						changed = true;
						lastCopy = i + 4;
						i += 4;
						continue;
					}
				}
			}
		}

		i++;
	}

	if (!changed) return rewriteDefinedPseudo(input);
	return rewriteDefinedPseudo(
		lastCopy < len ? out + input.slice(lastCopy) : out,
	);
}

/**
 * Remaps `:host-context(html...)` and `:host-context(:root...)` selectors in
 * ShadowRoot CSS to `:host-context(.vdom-html...)` so dark-mode and attribute
 * selectors on `<html>` match inside the hosted viewport, while rewriting
 * `:defined` / `:not(:defined)` for worker-upgraded custom elements.
 */
export function remapShadowRootSelector(
	selectorText: string,
	htmlClass = 'vdom-html',
	bodyClass = 'vdom-body',
): string {
	const input = decodeCssEscapes(selectorText, false);
	if (!REMAP_HINT_RE.test(input)) return input;
	let out = '';
	let changed = false;
	let lastCopy = 0;
	let i = 0;
	const len = input.length;
	let quote = 0;
	let attrDepth = 0;

	while (i < len) {
		const c = input.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 92 && i + 1 < len) {
			i += 2;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 91) {
			attrDepth++;
			i++;
			continue;
		}
		if (c === 93) {
			if (attrDepth > 0) attrDepth--;
			i++;
			continue;
		}
		if (attrDepth > 0) {
			i++;
			continue;
		}

		const prevCode = i > 0 ? input.charCodeAt(i - 1) : 0;
		if (
			c === 58 &&
			prevCode !== 58 &&
			i + 14 <= len &&
			matchAsciiLower4(input, i + 1, 104, 111, 115, 116) &&
			input.charCodeAt(i + 5) === 45 &&
			matchAsciiLower4(input, i + 6, 99, 111, 110, 116) &&
			(input.charCodeAt(i + 10) | 32) === 101 &&
			(input.charCodeAt(i + 11) | 32) === 120 &&
			(input.charCodeAt(i + 12) | 32) === 116 &&
			input.charCodeAt(i + 13) === 40
		) {
			let j = i + 14;
			let depth = 1;
			let innerQuote = 0;
			while (j < len && depth > 0) {
				const ic = input.charCodeAt(j);
				if (innerQuote !== 0) {
					if (ic === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (ic === innerQuote) innerQuote = 0;
				} else if (ic === 34 || ic === 39) {
					innerQuote = ic;
				} else if (ic === 40) {
					depth++;
				} else if (ic === 41) {
					depth--;
				}
				j++;
			}
			if (depth === 0) {
				const inner = input.slice(i + 14, j - 1);
				const remappedInner = remapRootSelector(inner, htmlClass, bodyClass);
				out += input.slice(lastCopy, i) + `:host-context(${remappedInner})`;
				changed = true;
				lastCopy = j;
				i = j;
				continue;
			}
		}
		i++;
	}

	if (!changed) return rewriteDefinedPseudo(input);
	return rewriteDefinedPseudo(
		lastCopy < len ? out + input.slice(lastCopy) : out,
	);
}

function unquoteFontFamily(name: string): string {
	const t = name.trim();
	if (
		(t.startsWith('"') && t.endsWith('"')) ||
		(t.startsWith("'") && t.endsWith("'"))
	) {
		return t.slice(1, -1);
	}
	return t;
}

function isFontSizeKeyword(lower: string): boolean {
	switch (lower) {
		case 'xx-small':
		case 'x-small':
		case 'small':
		case 'medium':
		case 'large':
		case 'x-large':
		case 'xx-large':
		case 'xxx-large':
		case 'smaller':
		case 'larger':
			return true;
		default:
			return false;
	}
}

export function rewriteFontShorthandValue(
	value: string,
	fontMap: Map<string, string>,
): string {
	if (fontMap.size === 0) return value;
	const len = value.length;
	let i = 0;
	let sizeEnd = -1;

	while (i < len) {
		while (i < len && isCssSpaceCode(value.charCodeAt(i))) i++;
		if (i >= len) break;
		const start = i;
		let paren = 0;
		let quote = 0;
		while (i < len) {
			const c = value.charCodeAt(i);
			if (quote !== 0) {
				if (c === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === quote) quote = 0;
				i++;
				continue;
			}
			if (c === 34 || c === 39) {
				quote = c;
				i++;
				continue;
			}
			if (c === 40) {
				paren++;
				i++;
				continue;
			}
			if (c === 41 && paren > 0) {
				paren--;
				i++;
				continue;
			}
			if (paren === 0 && (isCssSpaceCode(c) || c === 47)) break;
			i++;
		}
		const token = value.slice(start, i);
		const firstCode = token.charCodeAt(0);
		const isSize =
			(((firstCode >= 48 && firstCode <= 57) ||
				(firstCode === 46 &&
					token.length > 1 &&
					token.charCodeAt(1) >= 48 &&
					token.charCodeAt(1) <= 57)) &&
				!isAsciiDigits(token)) ||
			(() => {
				const lower = token.toLowerCase();
				return (
					isFontSizeKeyword(lower) ||
					lower.startsWith('calc(') ||
					lower.startsWith('clamp(') ||
					lower.startsWith('min(') ||
					lower.startsWith('max(') ||
					lower.startsWith('var(')
				);
			})();
		if (isSize) {
			let after = i;
			while (after < len && isCssSpaceCode(value.charCodeAt(after))) after++;
			if (after < len && value.charCodeAt(after) === 47) {
				after++;
				while (after < len && isCssSpaceCode(value.charCodeAt(after))) after++;
				let lhParen = 0;
				while (after < len) {
					const lc = value.charCodeAt(after);
					if (lc === 40) lhParen++;
					else if (lc === 41 && lhParen > 0) lhParen--;
					else if (lhParen === 0 && isCssSpaceCode(lc)) break;
					after++;
				}
			}
			sizeEnd = after;
			break;
		}
		if (i < len && value.charCodeAt(i) === 47) i++;
	}

	if (sizeEnd < 0 || sizeEnd >= len) return value;
	const prefix = value.slice(0, sizeEnd).trimEnd();
	const familyPart = value.slice(sizeEnd).trim();
	if (!familyPart) return value;
	const rewritten = rewriteFontFamilyValue(familyPart, fontMap);
	return `${prefix} ${rewritten}`;
}

export function rewriteFontFamilyValue(
	value: string,
	fontMap: Map<string, string>,
): string {
	if (fontMap.size === 0) return value;
	const parts = splitTopLevelByComma(value);
	let out = '';
	for (let i = 0; i < parts.length; i++) {
		const trimmed = parts[i].trim();
		let piece = trimmed;
		if (
			trimmed &&
			!(
				trimmed.length >= 4 &&
				(trimmed.charCodeAt(0) | 32) === 118 &&
				(trimmed.charCodeAt(1) | 32) === 97 &&
				(trimmed.charCodeAt(2) | 32) === 114 &&
				trimmed.charCodeAt(3) === 40
			)
		) {
			const raw = unquoteFontFamily(trimmed);
			let hasUpper = false;
			for (let j = 0; j < raw.length; j++) {
				const c = raw.charCodeAt(j);
				if (c >= 65 && c <= 90) {
					hasUpper = true;
					break;
				}
			}
			const mapped = fontMap.get(hasUpper ? raw.toLowerCase() : raw);
			if (mapped) piece = `"${mapped}"`;
		}
		out = i === 0 ? piece : `${out}, ${piece}`;
	}
	return out;
}

function needsKeyframeQuotes(name: string): boolean {
	for (let i = 0; i < name.length; i++) {
		const c = name.charCodeAt(i);
		if (c === 92 && i + 1 < name.length) {
			i++;
			continue;
		}
		if (
			isCssSpaceCode(c) ||
			c === 44 ||
			c === 40 ||
			c === 41 ||
			c === 123 ||
			c === 125 ||
			c === 59 ||
			c === 58 ||
			c === 34 ||
			c === 39
		) {
			return true;
		}
	}
	return false;
}

function formatKeyframeName(mapped: string): string {
	return needsKeyframeQuotes(mapped) ? `"${mapped}"` : mapped;
}

function rewriteSingleAnimationItem(
	item: string,
	keyframeMap: Map<string, string>,
): string {
	const trimmed = item.trim();
	if (!trimmed) return trimmed;
	// Tokenize by whitespace outside parentheses/quotes so functions like
	// `cubic-bezier(0.4, 0, 0.2, 1)` and `steps(4, end)` stay intact.
	let out = '';
	let start = 0;
	let depth = 0;
	let quote = 0;
	const len = trimmed.length;
	for (let i = 0; i <= len; i++) {
		const c = i < len ? trimmed.charCodeAt(i) : 32;
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 92 && i + 1 < len) {
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 40) {
			depth++;
			continue;
		}
		if (c === 41 && depth > 0) {
			depth--;
			continue;
		}
		if (depth === 0 && isCssSpaceCode(c)) {
			if (i > start) {
				const tok = trimmed.slice(start, i);
				let nextTok = tok;
				const tc0 = tok.charCodeAt(0);
				if (
					!(tc0 >= 48 && tc0 <= 57) &&
					!CSS_ANIMATION_KEYWORDS.has(tok) &&
					!CSS_ANIMATION_KEYWORDS.has(tok.toLowerCase())
				) {
					const unquoted = unquoteFontFamily(tok);
					const mapped = keyframeMap.get(unquoted);
					if (mapped) {
						nextTok = formatKeyframeName(mapped);
					}
				}
				out = out ? `${out} ${nextTok}` : nextTok;
			}
			start = i + 1;
		}
	}
	return out;
}

export function rewriteAnimationValue(
	value: string,
	keyframeMap: Map<string, string>,
): string {
	if (keyframeMap.size === 0) return value;
	if (value.indexOf(',') === -1) {
		return rewriteSingleAnimationItem(value, keyframeMap);
	}
	const items = splitTopLevelByComma(value);
	let out = '';
	for (let i = 0; i < items.length; i++) {
		const rewritten = rewriteSingleAnimationItem(items[i], keyframeMap);
		out = i === 0 ? rewritten : `${out}, ${rewritten}`;
	}
	return out;
}

function extractImportUrl(prelude: string): string | null {
	const urlMatch = IMPORT_URL_RE.exec(prelude);
	if (urlMatch) {
		return urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? null;
	}
	const strMatch = IMPORT_STR_RE.exec(prelude.trim());
	if (strMatch) {
		return strMatch[1] ?? strMatch[2] ?? null;
	}
	return null;
}

let lastRawInstanceId: string | undefined;
let lastSafePrefix = '';

export function makeSafeCssPrefix(instanceId: string): string {
	if (instanceId === lastRawInstanceId) return lastSafePrefix;
	let out = '';
	let start = 0;
	for (let i = 0; i < instanceId.length; i++) {
		const c = instanceId.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 45
		)
			continue;
		out += instanceId.slice(start, i) + '_';
		start = i + 1;
	}
	const res = `vdom-${start === 0 ? instanceId : out + instanceId.slice(start)}`;
	lastRawInstanceId = instanceId;
	lastSafePrefix = res;
	return res;
}

export function namespaceCustomPropertyName(
	property: string,
	prefix: string,
): string {
	if (property.charCodeAt(0) !== 45 || property.charCodeAt(1) !== 45) {
		return property;
	}
	const fullPrefix = `--${prefix}-`;
	if (property.startsWith(fullPrefix)) return property;
	return `${fullPrefix}${property.slice(2)}`;
}

export function namespaceCustomPropertiesInValue(
	value: string,
	prefix: string,
): string {
	if (value.indexOf('--') < 0 || value.indexOf('(') < 0) return value;
	const fullPrefix = `--${prefix}-`;
	let out = '';
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = value.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (
			(c | 32) === 118 &&
			i + 3 < len &&
			(value.charCodeAt(i + 1) | 32) === 97 &&
			(value.charCodeAt(i + 2) | 32) === 114 &&
			value.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(value.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			while (j < len && isCssSpaceCode(value.charCodeAt(j))) j++;
			if (
				j + 1 < len &&
				value.charCodeAt(j) === 45 &&
				value.charCodeAt(j + 1) === 45
			) {
				const nameStart = j;
				j += 2;
				while (
					j < len &&
					(isIdentCharCode(value.charCodeAt(j)) || value.charCodeAt(j) >= 0x80)
				) {
					j++;
				}
				if (j - nameStart > 2) {
					if (!value.startsWith(fullPrefix, nameStart)) {
						out += value.slice(lastCopy, nameStart) + fullPrefix;
						lastCopy = nameStart + 2;
					}
				}
				i = j;
				continue;
			}
		}
		i++;
	}

	if (lastCopy === 0) return value;
	return lastCopy < len ? out + value.slice(lastCopy) : out;
}

function isCustomPropIdentCode(c: number): boolean {
	return isIdentCharCode(c) || c >= 0x80;
}

function remapScopePrelude(
	prelude: string,
	htmlClass: string,
	bodyClass: string,
): string {
	if (!prelude.includes('(') || !REMAP_HINT_RE.test(prelude)) return prelude;
	let out = '';
	const len = prelude.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;
	while (i < len) {
		const c = prelude.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 40) {
			let j = i + 1;
			let depth = 1;
			let iq = 0;
			while (j < len && depth > 0) {
				const ic = prelude.charCodeAt(j);
				if (iq !== 0) {
					if (ic === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (ic === iq) iq = 0;
				} else if (ic === 34 || ic === 39) {
					iq = ic;
				} else if (ic === 40) {
					depth++;
				} else if (ic === 41) {
					depth--;
				}
				j++;
			}
			if (depth === 0) {
				const inner = prelude.slice(i + 1, j - 1);
				const remapped = remapRootSelector(inner, htmlClass, bodyClass);
				if (remapped !== inner) {
					out += prelude.slice(lastCopy, i + 1) + remapped + ')';
					lastCopy = j;
				}
				i = j;
				continue;
			}
		}
		i++;
	}
	if (lastCopy === 0) return prelude;
	return lastCopy < len ? out + prelude.slice(lastCopy) : out;
}

function namespaceStyleQueryBody(body: string, fullPrefix: string): string {
	const len = body.length;
	const parts: string[] = [];
	let lastCopy = 0;
	let quote = 0;
	const parenStack: boolean[] = [false];
	let i = 0;
	while (i < len) {
		const c = body.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 40) {
			parenStack.push(false);
			i++;
			continue;
		}
		if (c === 41) {
			if (parenStack.length > 1) parenStack.pop();
			i++;
			continue;
		}
		if (c === 58) {
			parenStack[parenStack.length - 1] = true;
			i++;
			continue;
		}
		const afterColon = parenStack[parenStack.length - 1];
		if (
			(c | 32) === 118 &&
			i + 3 < len &&
			(body.charCodeAt(i + 1) | 32) === 97 &&
			(body.charCodeAt(i + 2) | 32) === 114 &&
			body.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(body.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			while (j < len && isCssSpaceCode(body.charCodeAt(j))) j++;
			if (
				j + 1 < len &&
				body.charCodeAt(j) === 45 &&
				body.charCodeAt(j + 1) === 45
			) {
				const nameStart = j;
				j += 2;
				while (j < len && isCustomPropIdentCode(body.charCodeAt(j))) j++;
				if (j - nameStart > 2) {
					const propName = body.slice(nameStart, j);
					if (!propName.startsWith(fullPrefix)) {
						parts.push(
							body.slice(lastCopy, nameStart),
							`${fullPrefix}${propName.slice(2)}`,
						);
						lastCopy = j;
					}
				}
				i = j;
				continue;
			}
		}
		if (
			!afterColon &&
			c === 45 &&
			i + 1 < len &&
			body.charCodeAt(i + 1) === 45
		) {
			const prev = i > 0 ? body.charCodeAt(i - 1) : 0;
			if (prev === 0 || isCssSpaceCode(prev) || prev === 40) {
				const nameStart = i;
				let j = i + 2;
				while (j < len && isCustomPropIdentCode(body.charCodeAt(j))) j++;
				if (j - nameStart > 2) {
					const propName = body.slice(nameStart, j);
					if (!propName.startsWith(fullPrefix)) {
						parts.push(
							body.slice(lastCopy, nameStart),
							`${fullPrefix}${propName.slice(2)}`,
						);
						lastCopy = j;
					}
				}
				i = j;
				continue;
			}
		}
		i++;
	}
	if (parts.length === 0) return body;
	let out = parts[0];
	for (let k = 1; k < parts.length; k++) out += parts[k];
	if (lastCopy < len) out += body.slice(lastCopy);
	return out;
}

function namespaceCustomPropertiesInContainerPrelude(
	prelude: string,
	prefix: string,
): string {
	if (!prelude.includes('--') || !prelude.includes('(')) return prelude;
	const fullPrefix = `--${prefix}-`;
	const len = prelude.length;
	let out = '';
	let lastCopy = 0;
	let quote = 0;
	let i = 0;
	while (i < len) {
		const c = prelude.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (
			(c | 32) === 115 &&
			i + 6 <= len &&
			(prelude.charCodeAt(i + 1) | 32) === 116 &&
			(prelude.charCodeAt(i + 2) | 32) === 121 &&
			(prelude.charCodeAt(i + 3) | 32) === 108 &&
			(prelude.charCodeAt(i + 4) | 32) === 101 &&
			prelude.charCodeAt(i + 5) === 40 &&
			(i === 0 || !isIdentCharCode(prelude.charCodeAt(i - 1)))
		) {
			const bodyStart = i + 6;
			let j = bodyStart;
			let depth = 1;
			let iq = 0;
			while (j < len && depth > 0) {
				const ic = prelude.charCodeAt(j);
				if (iq !== 0) {
					if (ic === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (ic === iq) iq = 0;
				} else if (ic === 34 || ic === 39) {
					iq = ic;
				} else if (ic === 40) {
					depth++;
				} else if (ic === 41) {
					depth--;
				}
				j++;
			}
			if (depth === 0) {
				const body = prelude.slice(bodyStart, j - 1);
				const rewritten = namespaceStyleQueryBody(body, fullPrefix);
				if (rewritten !== body) {
					out += prelude.slice(lastCopy, bodyStart) + rewritten + ')';
					lastCopy = j;
				}
				i = j;
				continue;
			}
		}
		i++;
	}
	if (lastCopy === 0) return prelude;
	return lastCopy < len ? out + prelude.slice(lastCopy) : out;
}

function namespaceCustomPropertiesInKeyframesBlock(
	rawBlock: string,
	prefix: string,
): string {
	if (!rawBlock.includes('--')) return rawBlock;
	const fullPrefix = `--${prefix}-`;
	const len = rawBlock.length;
	const parts: string[] = [];
	let lastCopy = 0;
	let quote = 0;
	let braceDepth = 0;
	let atDeclStart = false;
	let i = 0;
	while (i < len) {
		const c = rawBlock.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (c === 123) {
			braceDepth++;
			atDeclStart = true;
			i++;
			continue;
		}
		if (c === 125) {
			if (braceDepth > 0) braceDepth--;
			atDeclStart = false;
			i++;
			continue;
		}
		if (c === 59 && braceDepth > 0) {
			atDeclStart = true;
			i++;
			continue;
		}
		if (braceDepth > 0 && atDeclStart) {
			if (isCssSpaceCode(c)) {
				i++;
				continue;
			}
			atDeclStart = false;
			if (c === 45 && i + 1 < len && rawBlock.charCodeAt(i + 1) === 45) {
				const nameStart = i;
				let j = i + 2;
				while (j < len && isCustomPropIdentCode(rawBlock.charCodeAt(j))) j++;
				let k = j;
				while (k < len && isCssSpaceCode(rawBlock.charCodeAt(k))) k++;
				if (j - nameStart > 2 && k < len && rawBlock.charCodeAt(k) === 58) {
					const propName = rawBlock.slice(nameStart, j);
					if (!propName.startsWith(fullPrefix)) {
						parts.push(
							rawBlock.slice(lastCopy, nameStart),
							`${fullPrefix}${propName.slice(2)}`,
						);
						lastCopy = j;
					}
					i = k + 1;
					continue;
				}
				i = j;
				continue;
			}
		}
		if (
			(c | 32) === 118 &&
			i + 3 < len &&
			(rawBlock.charCodeAt(i + 1) | 32) === 97 &&
			(rawBlock.charCodeAt(i + 2) | 32) === 114 &&
			rawBlock.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(rawBlock.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			while (j < len && isCssSpaceCode(rawBlock.charCodeAt(j))) j++;
			if (
				j + 1 < len &&
				rawBlock.charCodeAt(j) === 45 &&
				rawBlock.charCodeAt(j + 1) === 45
			) {
				const nameStart = j;
				j += 2;
				while (j < len && isCustomPropIdentCode(rawBlock.charCodeAt(j))) j++;
				if (j - nameStart > 2) {
					const propName = rawBlock.slice(nameStart, j);
					if (!propName.startsWith(fullPrefix)) {
						parts.push(
							rawBlock.slice(lastCopy, nameStart),
							`${fullPrefix}${propName.slice(2)}`,
						);
						lastCopy = j;
					}
				}
				i = j;
				continue;
			}
		}
		i++;
	}
	if (parts.length === 0) return rawBlock;
	let out = parts[0];
	for (let k = 1; k < parts.length; k++) out += parts[k];
	if (lastCopy < len) out += rawBlock.slice(lastCopy);
	return out;
}

const LIGHT_DARK_FUNC_RE = /(?:^|[^a-zA-Z0-9_-])light-dark\(/i;

const VAR_FUNC_RE = /(?:^|[^a-zA-Z0-9_-])var\(/i;

function replaceScopePseudo(sel: string, replacement: string): string {
	let idx = sel.indexOf(':');
	if (idx === -1) return sel;
	const len = sel.length;
	let out = '';
	let last = 0;
	while (idx !== -1 && idx + 6 <= len) {
		if (
			(sel.charCodeAt(idx + 1) | 32) === 115 &&
			(sel.charCodeAt(idx + 2) | 32) === 99 &&
			(sel.charCodeAt(idx + 3) | 32) === 111 &&
			(sel.charCodeAt(idx + 4) | 32) === 112 &&
			(sel.charCodeAt(idx + 5) | 32) === 101
		) {
			const next = idx + 6 < len ? sel.charCodeAt(idx + 6) : -1;
			const isIdent =
				(next >= 97 && next <= 122) ||
				(next >= 65 && next <= 90) ||
				(next >= 48 && next <= 57) ||
				next === 95 ||
				next === 45;
			if (!isIdent) {
				out += sel.slice(last, idx) + replacement;
				last = idx + 6;
				idx = sel.indexOf(':', last);
				continue;
			}
		}
		idx = sel.indexOf(':', idx + 1);
	}
	return last === 0 ? sel : out + sel.slice(last);
}

function stripCssComments(raw: string): string {
	let open = raw.indexOf('/*');
	if (open === -1) return raw;
	let out = '';
	let last = 0;
	while (open !== -1) {
		const close = raw.indexOf('*/', open + 2);
		if (close === -1) break;
		out += raw.slice(last, open);
		last = close + 2;
		open = raw.indexOf('/*', last);
	}
	return last === 0 ? raw : out + raw.slice(last);
}

function hasCssWsToken(lower: string, token: string): boolean {
	const tlen = token.length;
	let at = lower.indexOf(token);
	while (at !== -1) {
		const b = at === 0 ? 32 : lower.charCodeAt(at - 1);
		const beforeOk =
			b === 32 ||
			(b >= 9 && b <= 13) ||
			(b > 127 && CSS_WS_CHAR_RE.test(lower[at - 1]));
		const end = at + tlen;
		const a = end === lower.length ? 32 : lower.charCodeAt(end);
		const afterOk =
			a === 32 ||
			(a >= 9 && a <= 13) ||
			(a > 127 && CSS_WS_CHAR_RE.test(lower[end]));
		if (beforeOk && afterOk) return true;
		at = lower.indexOf(token, at + 1);
	}
	return false;
}

function checkColorSchemeDual(value: string): boolean | null {
	const lower = value.toLowerCase();
	if (!hasCssWsToken(lower, 'light') || !hasCssWsToken(lower, 'dark')) {
		return null;
	}
	return hasCssWsToken(lower, 'only');
}

function resolveColorSchemeDual(
	value: string,
	isDark: boolean | null,
): { isDual: boolean; value: string } {
	if (!VAR_FUNC_RE.test(value)) {
		const hasOnly = checkColorSchemeDual(value);
		if (hasOnly !== null) {
			if (isDark === null) return { isDual: true, value };
			const scheme = isDark ? 'dark' : 'light';
			return { isDual: true, value: hasOnly ? `only ${scheme}` : scheme };
		}
		return { isDual: false, value };
	}

	const len = value.length;
	let foundDual = false;
	let changed = false;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;

	while (i < len) {
		const c = value.charCodeAt(i);
		if (c === 34 || c === 39) {
			const q = c;
			i++;
			while (i < len) {
				if (value.charCodeAt(i) === 92 && i + 1 < len) {
					i += 2;
					continue;
				}
				if (value.charCodeAt(i) === q) {
					i++;
					break;
				}
				i++;
			}
			continue;
		}
		if (
			(c | 32) === 118 &&
			i + 3 < len &&
			(value.charCodeAt(i + 1) | 32) === 97 &&
			(value.charCodeAt(i + 2) | 32) === 114 &&
			value.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(value.charCodeAt(i - 1)))
		) {
			let depth = 1;
			let comma = -1;
			let j = i + 4;
			let q = 0;
			while (j < len && depth > 0) {
				const b = value.charCodeAt(j);
				if (q !== 0) {
					if (b === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (b === q) q = 0;
					j++;
					continue;
				}
				if (b === 34 || b === 39) q = b;
				else if (b === 40) depth++;
				else if (b === 41) {
					depth--;
					if (depth === 0) break;
				} else if (b === 44 && depth === 1 && comma < 0) {
					comma = j;
				}
				j++;
			}
			if (depth === 0) {
				if (comma >= 0) {
					const fbRaw = value.slice(comma + 1, j);
					const fbTrimStart = fbRaw.trimStart();
					const leadWs = fbRaw.length - fbTrimStart.length;
					const fbTrimmed = fbTrimStart.trimEnd();
					const fbStart = comma + 1 + leadWs;
					const fbEnd = fbStart + fbTrimmed.length;
					const sub = resolveColorSchemeDual(fbTrimmed, isDark);
					if (sub.isDual) {
						foundDual = true;
						if (sub.value !== fbTrimmed) {
							parts.push(value.slice(lastCopy, fbStart), sub.value);
							lastCopy = fbEnd;
							changed = true;
						}
					}
				}
				i = j + 1;
				continue;
			}
		}
		i++;
	}

	if (changed) {
		let out = parts.length ? parts[0] : '';
		for (let k = 1; k < parts.length; k++) out += parts[k];
		out += value.slice(lastCopy);
		return { isDual: foundDual, value: out };
	}
	return { isDual: foundDual, value };
}

export function scopeViewportUnitsInValue(value: string): string {
	if (!VIEWPORT_UNIT_HINT_RE.test(value)) return value;
	let out = '';
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = value.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		// Skip url(...) contents completely so URLs containing "100vw" are never rewritten.
		if (
			(c | 32) === 117 &&
			i + 3 < len &&
			(value.charCodeAt(i + 1) | 32) === 114 &&
			(value.charCodeAt(i + 2) | 32) === 108 &&
			value.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(value.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			let urlQuote = 0;
			let depth = 1;
			while (j < len && depth > 0) {
				const uc = value.charCodeAt(j);
				if (urlQuote !== 0) {
					if (uc === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (uc === urlQuote) urlQuote = 0;
				} else if (uc === 34 || uc === 39) {
					urlQuote = uc;
				} else if (uc === 40) {
					depth++;
				} else if (uc === 41) {
					depth--;
				}
				j++;
			}
			i = j;
			continue;
		}

		// Match a CSS numeric dimension followed by a viewport unit.
		const isDigit = c >= 48 && c <= 57;
		const isLeadingDot =
			c === 46 &&
			i + 1 < len &&
			value.charCodeAt(i + 1) >= 48 &&
			value.charCodeAt(i + 1) <= 57;
		if (isDigit || isLeadingDot) {
			const prevCode = i > 0 ? value.charCodeAt(i - 1) : 0;
			const partOfIdent =
				isAlnumOrUnderscoreCode(prevCode) ||
				(prevCode === 45 && i > 1 && isIdentCharCode(value.charCodeAt(i - 2)));
			if (!partOfIdent) {
				let j = i;
				if (isDigit) {
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
					if (
						j + 1 < len &&
						value.charCodeAt(j) === 46 &&
						value.charCodeAt(j + 1) >= 48 &&
						value.charCodeAt(j + 1) <= 57
					) {
						j++;
						while (j < len) {
							const dc = value.charCodeAt(j);
							if (dc < 48 || dc > 57) break;
							j++;
						}
					}
				} else {
					j++;
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
				}
				// Optional scientific notation exponent.
				if (j < len && (value.charCodeAt(j) | 32) === 101) {
					let k = j + 1;
					if (
						k < len &&
						(value.charCodeAt(k) === 43 || value.charCodeAt(k) === 45)
					) {
						k++;
					}
					if (
						k < len &&
						value.charCodeAt(k) >= 48 &&
						value.charCodeAt(k) <= 57
					) {
						while (k < len) {
							const dc = value.charCodeAt(k);
							if (dc < 48 || dc > 57) break;
							k++;
						}
						j = k;
					}
				}
				const unitStart = j;
				while (j < len && isAsciiAlphaCode(value.charCodeAt(j))) j++;
				const unitLen = j - unitStart;
				if (
					unitLen >= 2 &&
					unitLen <= 5 &&
					(j >= len || !isIdentCharCode(value.charCodeAt(j)))
				) {
					const u0 = value.charCodeAt(unitStart) | 32;
					if (u0 === 118 || u0 === 100 || u0 === 115 || u0 === 108) {
						let mapped = '';
						if (
							(unitLen === 2 || unitLen === 3) &&
							(unitLen === 2
								? u0 === 118
								: u0 !== 118 && (value.charCodeAt(unitStart + 1) | 32) === 118)
						) {
							const last = value.charCodeAt(j - 1) | 32;
							if (last === 119) mapped = 'cqw';
							else if (last === 104) mapped = 'cqh';
							else if (last === 105) mapped = 'cqi';
							else if (last === 98) mapped = 'cqb';
						} else if (
							(unitLen === 4 || unitLen === 5) &&
							(unitLen === 4
								? u0 === 118
								: u0 !== 118 && (value.charCodeAt(unitStart + 1) | 32) === 118)
						) {
							const mIdx = unitLen === 4 ? unitStart + 1 : unitStart + 2;
							if ((value.charCodeAt(mIdx) | 32) === 109) {
								const c1 = value.charCodeAt(mIdx + 1) | 32;
								const c2 = value.charCodeAt(mIdx + 2) | 32;
								if (c1 === 105 && c2 === 110) mapped = 'cqmin';
								else if (c1 === 97 && c2 === 120) mapped = 'cqmax';
							}
						}
						if (mapped) {
							out += value.slice(lastCopy, unitStart) + mapped;
							lastCopy = j;
							i = j;
							continue;
						}
					}
				}
				i = j;
				continue;
			}
		}

		i++;
	}

	if (out.length === 0) return value;
	return lastCopy < len ? out + value.slice(lastCopy) : out;
}

function formatPxNumber(px: number): string {
	const rounded = Math.round(px * 10000) / 10000;
	return `${rounded}px`;
}

function parseSimpleCssNumber(s: string, start: number, end: number): number {
	let intVal = 0;
	let fracVal = 0;
	let fracScale = 1;
	let digits = 0;
	let sawDot = false;
	for (let k = start; k < end; k++) {
		const dc = s.charCodeAt(k);
		if (dc >= 48 && dc <= 57) {
			if (digits >= 15) return Number.parseFloat(s.slice(start, end));
			if (sawDot) {
				fracVal = fracVal * 10 + (dc - 48);
				fracScale *= 10;
			} else {
				intVal = intVal * 10 + (dc - 48);
			}
			digits++;
		} else if (dc === 46 && !sawDot) {
			sawDot = true;
		} else {
			return Number.parseFloat(s.slice(start, end));
		}
	}
	return sawDot ? intVal + fracVal / fracScale : intVal;
}

function resolveRootRelativeUnitsInMathExpr(value: string): string {
	const len = value.length;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = value.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}

		const isDigit = c >= 48 && c <= 57;
		const isLeadingDot =
			c === 46 &&
			i + 1 < len &&
			value.charCodeAt(i + 1) >= 48 &&
			value.charCodeAt(i + 1) <= 57;
		if (isDigit || isLeadingDot) {
			const prevCode = i > 0 ? value.charCodeAt(i - 1) : 0;
			const partOfIdent =
				isAlnumOrUnderscoreCode(prevCode) ||
				(prevCode === 45 && i > 1 && isIdentCharCode(value.charCodeAt(i - 2)));
			if (!partOfIdent) {
				let j = i;
				if (isDigit) {
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
					if (
						j + 1 < len &&
						value.charCodeAt(j) === 46 &&
						value.charCodeAt(j + 1) >= 48 &&
						value.charCodeAt(j + 1) <= 57
					) {
						j++;
						while (j < len) {
							const dc = value.charCodeAt(j);
							if (dc < 48 || dc > 57) break;
							j++;
						}
					}
				} else {
					j++;
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
				}
				// Optional scientific notation exponent.
				if (j < len && (value.charCodeAt(j) | 32) === 101) {
					let k = j + 1;
					if (
						k < len &&
						(value.charCodeAt(k) === 43 || value.charCodeAt(k) === 45)
					) {
						k++;
					}
					if (
						k < len &&
						value.charCodeAt(k) >= 48 &&
						value.charCodeAt(k) <= 57
					) {
						while (k < len) {
							const dc = value.charCodeAt(k);
							if (dc < 48 || dc > 57) break;
							k++;
						}
						j = k;
					}
				}
				const unitStart = j;
				if (j < len && value.charCodeAt(j) === 37) {
					const num = parseSimpleCssNumber(value, i, unitStart);
					if (Number.isFinite(num)) {
						parts.push(
							value.slice(lastCopy, i),
							formatPxNumber((num / 100) * 16),
						);
						lastCopy = j + 1;
					}
					i = j + 1;
					continue;
				}
				while (j < len && isAsciiAlphaCode(value.charCodeAt(j))) j++;
				const uLen = j - unitStart;
				if (
					(uLen === 2 || uLen === 3) &&
					(j >= len || !isIdentCharCode(value.charCodeAt(j)))
				) {
					const isEm =
						uLen === 2 &&
						(value.charCodeAt(unitStart) | 32) === 101 &&
						(value.charCodeAt(unitStart + 1) | 32) === 109;
					const isRem =
						uLen === 3 &&
						(value.charCodeAt(unitStart) | 32) === 114 &&
						(value.charCodeAt(unitStart + 1) | 32) === 101 &&
						(value.charCodeAt(unitStart + 2) | 32) === 109;
					if (isEm || isRem) {
						const num = parseSimpleCssNumber(value, i, unitStart);
						if (Number.isFinite(num)) {
							parts.push(value.slice(lastCopy, i), formatPxNumber(num * 16));
							lastCopy = j;
						}
					}
				}
				i = j;
				continue;
			}
		}

		i++;
	}

	if (parts.length === 0) return value;
	let out = parts[0];
	for (let k = 1; k < parts.length; k++) out += parts[k];
	if (lastCopy < len) out += value.slice(lastCopy);
	return out;
}

/**
 * Resolves a root (`html` / `:root`) `font-size` CSS value to a value suitable
 * for `--vdom-rem`, avoiding cyclic `var(--vdom-rem)` references and
 * converting relative root units (`%`, `em`, `rem`) against the 16px browser
 * initial font size.
 */
export function resolveRootFontSizeForRem(rawValue: string): string | null {
	const trimmed = rawValue.trim();
	if (!trimmed) return null;
	const c0 = trimmed.charCodeAt(0);
	let lower: string | null = null;
	if ((c0 < 48 || c0 > 57) && c0 !== 46) {
		lower = trimmed.toLowerCase();
		const kwPx = rootFontSizeKeywordPx(lower);
		if (kwPx !== undefined) {
			return kwPx;
		}
		if (
			lower === 'inherit' ||
			lower === 'smaller' ||
			lower === 'larger' ||
			lower.includes('var(')
		) {
			return null;
		}
	}
	const tLen = trimmed.length;
	if (tLen >= 2 && trimmed.charCodeAt(tLen - 1) === 37) {
		const num = parseDecimalSlice(trimmed, tLen - 1, true);
		if (Number.isFinite(num) && num >= 0) {
			return formatPxNumber((num / 100) * 16);
		}
		return null;
	}
	if (
		tLen >= 3 &&
		(trimmed.charCodeAt(tLen - 2) | 32) === 101 &&
		(trimmed.charCodeAt(tLen - 1) | 32) === 109
	) {
		const end =
			tLen >= 4 && (trimmed.charCodeAt(tLen - 3) | 32) === 114
				? tLen - 3
				: tLen - 2;
		const num = parseDecimalSlice(trimmed, end, true);
		if (Number.isFinite(num) && num >= 0) {
			return formatPxNumber(num * 16);
		}
		return null;
	}
	// Resolve `%`, `em`, and `rem` inside CSS math expressions (`calc`/`min`/`max`/`clamp`)
	// against the 16px initial root font size so `--vdom-rem` stays a concrete length
	// when substituted into non-font-size properties (e.g. margin/padding/outline).
	if (
		lower !== null &&
		(lower.startsWith('calc(') ||
			lower.startsWith('min(') ||
			lower.startsWith('max(') ||
			lower.startsWith('clamp('))
	) {
		return resolveRootRelativeUnitsInMathExpr(trimmed);
	}
	// If the root font-size uses `rem` inside another expression, resolve `rem`
	// against 16px so `--vdom-rem` never references itself cyclically.
	if (REM_UNIT_HINT_RE.test(trimmed)) {
		return scopeRemUnitsInValue(trimmed, '16px');
	}
	return trimmed;
}

/**
 * Extracts the `<font-size>` token from a CSS `font` shorthand value (e.g.
 * `400 10px/1.4 Roboto, sans-serif` -> `10px`).
 */
function isAsciiWsCode(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}

function isAsciiDigits(s: string): boolean {
	if (s.length === 0) return false;
	for (let k = 0; k < s.length; k++) {
		const c = s.charCodeAt(k);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

function fastAtName(name: string): string {
	switch (name) {
		case 'media':
		case 'supports':
		case 'layer':
		case 'container':
		case 'scope':
		case 'starting-style':
		case 'keyframes':
		case 'font-face':
		case 'import':
		case 'charset':
		case 'property':
			return name;
		default:
			return name.toLowerCase();
	}
}

function extractFontSizeFromShorthand(shorthand: string): string | null {
	const len = shorthand.length;
	let i = 0;
	while (i < len) {
		while (i < len && isAsciiWsCode(shorthand.charCodeAt(i))) i++;
		if (i >= len) break;
		const start = i;
		while (i < len && !isAsciiWsCode(shorthand.charCodeAt(i))) i++;
		const slashIdx = shorthand.indexOf('/', start);
		const candidate =
			slashIdx >= start && slashIdx < i
				? shorthand.slice(start, slashIdx)
				: shorthand.slice(start, i);
		const c0 = candidate.charCodeAt(0);
		if ((c0 >= 48 && c0 <= 57) || c0 === 46) {
			if (isFontSizeLengthToken(candidate)) return candidate;
		}
		const lower = candidate.toLowerCase();
		if (
			rootFontSizeKeywordPx(lower) !== undefined ||
			isFontSizeLengthToken(lower)
		) {
			return candidate;
		}
	}
	return null;
}

function isComputedLengthUnit(unit: string): boolean {
	switch (unit) {
		case '%':
		case 'px':
		case 'em':
		case 'rem':
		case 'pt':
		case 'pc':
		case 'in':
		case 'cm':
		case 'mm':
		case 'q':
		case 'vw':
		case 'vh':
		case 'dvw':
		case 'dvh':
		case 'svw':
		case 'svh':
		case 'lvw':
		case 'lvh':
		case 'vi':
		case 'vb':
		case 'vmin':
		case 'vmax':
		case 'dvmin':
		case 'dvmax':
		case 'svmin':
		case 'svmax':
		case 'lvmin':
		case 'lvmax':
			return true;
		default:
			return false;
	}
}

function parseDecimalSlice(s: string, end: number, allowPlus: boolean): number {
	if (end <= 0) return Number.NaN;
	let i = 0;
	const c0 = s.charCodeAt(0);
	let sign = 1;
	if (c0 === 45 || (allowPlus && c0 === 43)) {
		if (c0 === 45) sign = -1;
		i = 1;
		if (i >= end) return Number.NaN;
	}
	const intStart = i;
	let intVal = 0;
	while (i < end) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intVal = intVal * 10 + (c - 48);
			i++;
		} else {
			break;
		}
	}
	const hasInt = i > intStart;
	let fracVal = 0;
	let fracScale = 1;
	if (i < end) {
		if (s.charCodeAt(i) !== 46) return Number.NaN;
		i++;
		const fracStart = i;
		while (i < end) {
			const c = s.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				fracVal = fracVal * 10 + (c - 48);
				fracScale *= 10;
				i++;
			} else {
				break;
			}
		}
		if (i === fracStart || i !== end) return Number.NaN;
	} else if (!hasInt) {
		return Number.NaN;
	}
	if (end > 15) return Number.parseFloat(s.slice(0, end));
	return sign * (intVal + fracVal / fracScale);
}

function isFontSizeLengthToken(s: string): boolean {
	const len = s.length;
	if (len === 0) return false;
	let i = 0;
	const c0 = s.charCodeAt(0);
	if (c0 === 43 || c0 === 45) {
		i = 1;
		if (i >= len) return false;
	}
	const intStart = i;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) i++;
		else break;
	}
	const hasInt = i > intStart;
	if (i < len && s.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < len) {
			const c = s.charCodeAt(i);
			if (c >= 48 && c <= 57) i++;
			else break;
		}
		if (i === fracStart) return false;
	} else if (!hasInt) {
		return false;
	}
	const rem = len - i;
	const u0 = s.charCodeAt(i);
	if (rem === 1) return u0 === 37 || u0 === 113;
	if (rem === 2) {
		const u1 = s.charCodeAt(i + 1);
		return (
			(u0 === 112 && (u1 === 120 || u1 === 116 || u1 === 99)) ||
			(u0 === 101 && u1 === 109) ||
			(u0 === 105 && u1 === 110) ||
			(u0 === 99 && u1 === 109) ||
			(u0 === 109 && u1 === 109) ||
			(u0 === 118 && (u1 === 119 || u1 === 104))
		);
	}
	if (rem === 3) {
		const u1 = s.charCodeAt(i + 1);
		const u2 = s.charCodeAt(i + 2);
		if (u0 === 114 && u1 === 101 && u2 === 109) return true;
		if (
			(u0 === 100 || u0 === 115 || u0 === 108) &&
			u1 === 118 &&
			(u2 === 119 || u2 === 104)
		) {
			return true;
		}
		if (
			u0 === 99 &&
			u1 === 113 &&
			(u2 === 119 || u2 === 104 || u2 === 105 || u2 === 98)
		) {
			return true;
		}
		return false;
	}
	if (rem === 4) {
		const u1 = s.charCodeAt(i + 1);
		const u2 = s.charCodeAt(i + 2);
		const u3 = s.charCodeAt(i + 3);
		return (
			u0 === 118 &&
			((u1 === 109 && u2 === 105 && u3 === 110) ||
				(u1 === 109 && u2 === 97 && u3 === 120))
		);
	}
	if (rem === 5) {
		return (
			u0 === 99 &&
			s.charCodeAt(i + 1) === 113 &&
			((s.charCodeAt(i + 2) === 109 &&
				s.charCodeAt(i + 3) === 105 &&
				s.charCodeAt(i + 4) === 110) ||
				(s.charCodeAt(i + 2) === 109 &&
					s.charCodeAt(i + 3) === 97 &&
					s.charCodeAt(i + 4) === 120))
		);
	}
	return false;
}

/**
 * Rewrites CSS `rem` length tokens in a declaration value to
 * `calc(<num> * var(--vdom-rem, 16px))` (or `calc(<num> * <remBase>)` when
 * resolving root `font-size` itself), skipping quoted strings, `url(...)`, and
 * identifiers.
 */
export function scopeRemUnitsInValue(
	value: string,
	remBase = 'var(--vdom-rem, 16px)',
): string {
	if (!REM_UNIT_HINT_RE.test(value)) return value;
	let out = '';
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;

	while (i < len) {
		const c = value.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		// Skip url(...) contents completely.
		if (
			(c | 32) === 117 &&
			i + 3 < len &&
			(value.charCodeAt(i + 1) | 32) === 114 &&
			(value.charCodeAt(i + 2) | 32) === 108 &&
			value.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(value.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			let urlQuote = 0;
			let depth = 1;
			while (j < len && depth > 0) {
				const uc = value.charCodeAt(j);
				if (urlQuote !== 0) {
					if (uc === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (uc === urlQuote) urlQuote = 0;
				} else if (uc === 34 || uc === 39) {
					urlQuote = uc;
				} else if (uc === 40) {
					depth++;
				} else if (uc === 41) {
					depth--;
				}
				j++;
			}
			i = j;
			continue;
		}

		// Match optional unary +/- followed by a CSS numeric dimension with unit `rem`.
		const isSign = c === 45 || c === 43;
		const numStart = i;
		let numDigitPos = i;
		if (isSign) {
			const prevCode = i > 0 ? value.charCodeAt(i - 1) : 0;
			// Only treat +/- as a unary sign when not immediately after an ident char or ')'.
			if (isIdentCharCode(prevCode) || prevCode === 41) {
				i++;
				continue;
			}
			numDigitPos = i + 1;
			if (numDigitPos >= len) {
				i++;
				continue;
			}
		}
		const dc0 = value.charCodeAt(numDigitPos);
		const isDigit = dc0 >= 48 && dc0 <= 57;
		const isLeadingDot =
			dc0 === 46 &&
			numDigitPos + 1 < len &&
			value.charCodeAt(numDigitPos + 1) >= 48 &&
			value.charCodeAt(numDigitPos + 1) <= 57;

		if (isDigit || isLeadingDot) {
			const prevCode = numStart > 0 ? value.charCodeAt(numStart - 1) : 0;
			const partOfIdent =
				isAlnumOrUnderscoreCode(prevCode) ||
				(prevCode === 45 &&
					numStart > 1 &&
					isIdentCharCode(value.charCodeAt(numStart - 2)));
			if (!partOfIdent) {
				let j = numDigitPos;
				if (isDigit) {
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
					if (
						j + 1 < len &&
						value.charCodeAt(j) === 46 &&
						value.charCodeAt(j + 1) >= 48 &&
						value.charCodeAt(j + 1) <= 57
					) {
						j++;
						while (j < len) {
							const dc = value.charCodeAt(j);
							if (dc < 48 || dc > 57) break;
							j++;
						}
					}
				} else {
					j++;
					while (j < len) {
						const dc = value.charCodeAt(j);
						if (dc < 48 || dc > 57) break;
						j++;
					}
				}
				// Optional scientific notation exponent.
				if (j < len && (value.charCodeAt(j) | 32) === 101) {
					let k = j + 1;
					if (
						k < len &&
						(value.charCodeAt(k) === 43 || value.charCodeAt(k) === 45)
					) {
						k++;
					}
					if (
						k < len &&
						value.charCodeAt(k) >= 48 &&
						value.charCodeAt(k) <= 57
					) {
						while (k < len) {
							const dc = value.charCodeAt(k);
							if (dc < 48 || dc > 57) break;
							k++;
						}
						j = k;
					}
				}
				const unitStart = j;
				while (j < len && isAsciiAlphaCode(value.charCodeAt(j))) j++;
				if (
					j - unitStart === 3 &&
					(value.charCodeAt(unitStart) | 32) === 114 &&
					(value.charCodeAt(unitStart + 1) | 32) === 101 &&
					(value.charCodeAt(unitStart + 2) | 32) === 109 &&
					(j >= len || !isIdentCharCode(value.charCodeAt(j)))
				) {
					const numText = value.slice(numStart, unitStart);
					out +=
						value.slice(lastCopy, numStart) +
						'calc(' +
						numText +
						' * ' +
						remBase +
						')';
					lastCopy = j;
					i = j;
					continue;
				}
				i = j;
				continue;
			}
		}

		i++;
	}

	if (lastCopy === 0) return value;
	return lastCopy < len ? out + value.slice(lastCopy) : out;
}

/**
 * Checks whether a single remapped complex selector targets the virtual root
 * element (`.<htmlClass>`) as its subject (rightmost compound selector).
 */
function isRootSubjectSelector(
	singleSelector: string,
	htmlClassToken: string,
): boolean {
	const s = singleSelector.trim();
	if (!s || (!s.includes(htmlClassToken) && !s.includes(':host'))) return false;
	// Find the start of the rightmost compound selector (after the last top-level combinator).
	let depth = 0;
	let quote = 0;
	let lastCombinatorEnd = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92) i++;
			else if (c === quote) quote = 0;
			continue;
		}
		if (c === 92 && i + 1 < s.length) {
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 40 || c === 91) {
			depth++;
			continue;
		}
		if (c === 41 || c === 93) {
			if (depth > 0) depth--;
			continue;
		}
		if (
			depth === 0 &&
			(isCssSpaceCode(c) || c === 62 || c === 43 || c === 126)
		) {
			lastCombinatorEnd = i + 1;
		}
	}
	const subject = s.slice(lastCombinatorEnd);
	const whereToken = `div:where(${htmlClassToken})`;
	let parenDepth = 0;
	let bracketDepth = 0;
	let sq = 0;
	for (let k = 0; k < subject.length; k++) {
		const c = subject.charCodeAt(k);
		if (sq !== 0) {
			if (c === 92 && k + 1 < subject.length) k++;
			else if (c === sq) sq = 0;
			continue;
		}
		if (c === 92 && k + 1 < subject.length) {
			k++;
			continue;
		}
		if (c === 34 || c === 39) {
			sq = c;
			continue;
		}
		if (parenDepth === 0 && bracketDepth === 0) {
			if (subject.startsWith(htmlClassToken, k)) {
				const afterIdx = k + htmlClassToken.length;
				if (
					afterIdx >= subject.length ||
					!isIdentCharCode(subject.charCodeAt(afterIdx))
				) {
					return true;
				}
			} else if (
				subject.startsWith(whereToken, k) &&
				(k === 0 || !isIdentCharCode(subject.charCodeAt(k - 1)))
			) {
				return true;
			} else if (subject.startsWith(':host', k)) {
				const afterHost = k + 5;
				if (
					afterHost >= subject.length ||
					!isIdentCharCode(subject.charCodeAt(afterHost))
				) {
					return true;
				}
			}
		}
		if (c === 40) parenDepth++;
		else if (c === 41 && parenDepth > 0) parenDepth--;
		else if (c === 91) bracketDepth++;
		else if (c === 93 && bracketDepth > 0) bracketDepth--;
	}
	return false;
}

const NO_ROOT_SELECTORS: { allRoot: boolean; rootSelectors: string[] } = {
	allRoot: false,
	rootSelectors: [],
};

function classifyRootSelectors(
	scopedSelector: string,
	htmlClass: string,
): { allRoot: boolean; rootSelectors: string[] } {
	const htmlClassToken = `.${htmlClass}`;
	if (
		!scopedSelector.includes(htmlClassToken) &&
		!scopedSelector.includes(':host')
	) {
		return NO_ROOT_SELECTORS;
	}
	const parts = splitTopLevelByComma(scopedSelector);
	const rootSelectors: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const sel = parts[i].trim();
		if (sel && isRootSubjectSelector(sel, htmlClassToken)) {
			rootSelectors.push(sel);
		}
	}
	return {
		allRoot: rootSelectors.length > 0 && rootSelectors.length === parts.length,
		rootSelectors,
	};
}

const LEGACY_FONT_FACE_CANDIDATE_RE =
	/\bformat\(\s*['"]?(?:embedded-opentype|svg)['"]?\s*\)|url\(\s*['"]?[^)'"]+\.(?:eot|svg)(?:[?#][^)'"]*)?['"]?\s*\)/i;
const WOFF2_FONT_FACE_CANDIDATE_RE =
	/\bformat\(\s*['"]?woff2['"]?\s*\)|url\(\s*['"]?[^)'"]+\.woff2(?:[?#][^)'"]*)?['"]?\s*\)/i;
const LOCAL_FONT_FACE_CANDIDATE_RE = /^local\(/i;

function pruneLegacyFontFaceSrc(rawValue: string): string {
	const rawParts = splitTopLevelByComma(rawValue);
	const modern: string[] = [];
	let hasWoff2 = false;
	for (let i = 0; i < rawParts.length; i++) {
		const part = rawParts[i]!.trim();
		if (!part || LEGACY_FONT_FACE_CANDIDATE_RE.test(part)) continue;
		modern.push(part);
		if (!hasWoff2 && WOFF2_FONT_FACE_CANDIDATE_RE.test(part)) {
			hasWoff2 = true;
		}
	}
	const n = modern.length;
	if (n === 0) return '';
	if (n === 1) return modern[0]!;
	if (hasWoff2) {
		let out = '';
		for (let i = 0; i < n; i++) {
			const part = modern[i]!;
			if (
				(part.length >= 6 &&
					(part.charCodeAt(0) | 32) === 108 &&
					(part.startsWith('local(') ||
						LOCAL_FONT_FACE_CANDIDATE_RE.test(part))) ||
				WOFF2_FONT_FACE_CANDIDATE_RE.test(part)
			) {
				out = out ? `${out}, ${part}` : part;
			}
		}
		return out;
	}
	let out = modern[0]!;
	for (let i = 1; i < n; i++) out += `, ${modern[i]!}`;
	return out;
}

const SCOPE_CSS_CACHE_MAX_ENTRIES = 512;
const SCOPE_CSS_CACHE_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB

interface ScopeCSSCacheEntry {
	css: string;
	optsKey: string;
	flags: number;
	prefix: string;
	htmlClass: string;
	bodyClass: string;
	baseUrl: string;
	simpleOpts: boolean;
	cacheKey: string;
	result: ScopedCSSResult;
	bytes: number;
	rulesGetterDesc?: PropertyDescriptor;
}

export interface ScopeCSSCacheStats {
	entries: number;
	bytes: number;
	hits: number;
	misses: number;
	evictions: number;
	maxEntries: number;
	maxBytes: number;
}

const scopeCssCache = new Map<string, ScopeCSSCacheEntry>();
const scopeCssByText = new Map<string, ScopeCSSCacheEntry>();
let scopeCssMruKey: string | null = null;
let scopeCssCacheBytes = 0;
let scopeCssCacheHits = 0;
let scopeCssCacheMisses = 0;
let scopeCssCacheEvictions = 0;

function hashCssFnv1aPair(css: string): string {
	// Two independent 32-bit FNV-1a lanes (forward + salted step) to avoid BigInt allocations.
	// Cap work on multi-megabyte stylesheets (e.g. YouTube) by sampling head, tail, and
	// strided middle characters so getComputedStyle never stalls in js2wasm.
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	const len = css.length;
	if (len <= 2048) {
		for (let i = 0; i < len; i++) {
			const code = css.charCodeAt(i);
			h1 ^= code;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= code ^ ((i & 0xff) << 8);
			h2 = Math.imul(h2, 0x01000193);
		}
	} else {
		for (let i = 0; i < 512; i++) {
			const code = css.charCodeAt(i);
			h1 ^= code;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= code ^ ((i & 0xff) << 8);
			h2 = Math.imul(h2, 0x01000193);
		}
		const midEnd = len - 512;
		const step = Math.max(1, (midEnd - 512) >> 9);
		for (let i = 512; i < midEnd; i += step) {
			const code = css.charCodeAt(i);
			h1 ^= code;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= code ^ ((i & 0xff) << 8);
			h2 = Math.imul(h2, 0x01000193);
		}
		for (let i = midEnd; i < len; i++) {
			const code = css.charCodeAt(i);
			h1 ^= code;
			h1 = Math.imul(h1, 0x01000193);
			h2 ^= code ^ ((i & 0xff) << 8);
			h2 = Math.imul(h2, 0x01000193);
		}
	}
	return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${len}`;
}

function serializeMediaEnvKey(env: MediaQueryEnv | undefined): string {
	if (!env) return '';
	return `${env.width},${env.height},${env.colorScheme},${env.mediaType},${env.dpr ?? ''},${env.devicePixelRatio ?? ''},${env.reducedMotion ?? ''},${env.forcedColors ?? ''},${env.prefersContrast ?? ''},${env.prefersReducedTransparency ?? ''},${env.invertedColors ?? ''},${env.colorGamut ?? ''},${env.hover ?? ''},${env.anyHover ?? ''},${env.pointer ?? ''},${env.anyPointer ?? ''}`;
}

const IMPORT_AT_RE = /@import\b/i;

function fingerprintSharedMap(map: Map<string, string> | undefined): string {
	if (!map || map.size === 0) return '';
	let h = 2166136261 ^ map.size;
	if (map.size > 8) {
		for (const [k, v] of map) {
			const kl = k.length;
			h = Math.imul(h ^ kl, 0x01000193);
			if (kl > 0) {
				h = Math.imul(
					h ^
						k.charCodeAt(0) ^
						(k.charCodeAt(kl >> 1) << 8) ^
						(k.charCodeAt(kl - 1) << 16),
					0x01000193,
				);
			}
			const vl = v.length;
			h = Math.imul(h ^ vl, 0x01000193);
			if (vl > 0) {
				h = Math.imul(
					h ^
						v.charCodeAt(0) ^
						(v.charCodeAt(vl >> 1) << 8) ^
						(v.charCodeAt(vl - 1) << 16),
					0x01000193,
				);
			}
		}
		return `${map.size}:${(h >>> 0).toString(36)}`;
	}
	for (const [k, v] of map) {
		for (let i = 0; i < k.length; i++) {
			h ^= k.charCodeAt(i);
			h = Math.imul(h, 0x01000193);
		}
		h ^= 58;
		h = Math.imul(h, 0x01000193);
		for (let i = 0; i < v.length; i++) {
			h ^= v.charCodeAt(i);
			h = Math.imul(h, 0x01000193);
		}
		h ^= 44;
		h = Math.imul(h, 0x01000193);
	}
	return `${map.size}:${(h >>> 0).toString(36)}`;
}

function buildScopeCssOptsKey(
	prefix: string,
	options: ScopeCSSOptions,
	wasmReady: boolean,
): string {
	const flags =
		(options.namespaceCustomProps === true ? 1 : 0) |
		(options.scopeViewportUnits === true ? 2 : 0) |
		(options.scopeRemUnits !== false ? 4 : 0) |
		(options.hoistFontFaces === true ? 8 : 0) |
		(options.hoistProperties === true ? 16 : 0) |
		(options.shadowRootMode === true ? 32 : 0) |
		(wasmReady ? 64 : 0);
	const htmlClass = options.htmlClass ?? 'vdom-html';
	const bodyClass = options.bodyClass ?? 'vdom-body';
	const baseUrl = options.baseUrl ?? '';
	const mediaKey = serializeMediaEnvKey(options.mediaEnv);
	const kfKey = fingerprintSharedMap(options.sharedKeyframes);
	const fontKey = fingerprintSharedMap(options.sharedFonts);
	return `${flags}|${prefix}|${htmlClass}|${bodyClass}|${baseUrl}|${mediaKey}|${kfKey}|${fontKey}`;
}

function buildScopeCssCacheKey(
	css: string,
	prefix: string,
	options: ScopeCSSOptions,
	wasmReady: boolean,
): string {
	return `${hashCssFnv1aPair(css)}|${buildScopeCssOptsKey(prefix, options, wasmReady)}`;
}

function cloneScopedCSSResult(
	cached: ScopedCSSResult,
	sharedKeyframes?: Map<string, string>,
	sharedFonts?: Map<string, string>,
	rulesGetterDesc?: PropertyDescriptor,
): ScopedCSSResult {
	let keyframes: Map<string, string>;
	if (sharedKeyframes) {
		if (cached.keyframes.size > 0) {
			for (const [k, v] of cached.keyframes) {
				if (!sharedKeyframes.has(k)) sharedKeyframes.set(k, v);
			}
		}
		keyframes = sharedKeyframes;
	} else {
		keyframes =
			cached.keyframes.size > 0 ? new Map(cached.keyframes) : new Map();
	}
	let fonts: Map<string, string>;
	if (sharedFonts) {
		if (cached.fonts.size > 0) {
			for (const [k, v] of cached.fonts) {
				if (!sharedFonts.has(k)) sharedFonts.set(k, v);
			}
		}
		fonts = sharedFonts;
	} else {
		fonts = cached.fonts.size > 0 ? new Map(cached.fonts) : new Map();
	}
	const imports = cached.imports.length > 0 ? cached.imports.slice() : [];
	if (rulesGetterDesc) {
		const out = {
			css: cached.css,
			fontFacesCss: cached.fontFacesCss,
			propertiesCss: cached.propertiesCss,
			imports,
			keyframes,
			fonts,
			hasMediaRules: cached.hasMediaRules,
		} as ScopedCSSResult;
		Object.defineProperty(out, 'rules', rulesGetterDesc);
		return out;
	}
	return {
		css: cached.css,
		fontFacesCss: cached.fontFacesCss,
		propertiesCss: cached.propertiesCss,
		rules: cached.rules,
		imports,
		keyframes,
		fonts,
		hasMediaRules: cached.hasMediaRules,
	};
}

function estimateScopedCSSBytes(css: string, result: ScopedCSSResult): number {
	return (
		css.length +
		result.css.length +
		result.fontFacesCss.length +
		result.propertiesCss.length
	);
}

/** Clears the bounded `scopeCSS` LRU rewrite cache and resets its counters. */
export function clearScopedCSSCache(): void {
	scopeCssCache.clear();
	scopeCssByText.clear();
	scopeCssMruKey = null;
	scopeCssCacheBytes = 0;
	scopeCssCacheHits = 0;
	scopeCssCacheMisses = 0;
	scopeCssCacheEvictions = 0;
}

/** Returns current occupancy and hit/miss counters for the `scopeCSS` LRU cache. */
export function getScopedCSSCacheStats(): ScopeCSSCacheStats {
	return {
		entries: scopeCssCache.size,
		bytes: scopeCssCacheBytes,
		hits: scopeCssCacheHits,
		misses: scopeCssCacheMisses,
		evictions: scopeCssCacheEvictions,
		maxEntries: SCOPE_CSS_CACHE_MAX_ENTRIES,
		maxBytes: SCOPE_CSS_CACHE_MAX_BYTES,
	};
}

function scopeCssFlags(options: ScopeCSSOptions, wasmReady: boolean): number {
	return (
		(options.namespaceCustomProps === true ? 1 : 0) |
		(options.scopeViewportUnits === true ? 2 : 0) |
		(options.scopeRemUnits !== false ? 4 : 0) |
		(options.hoistFontFaces === true ? 8 : 0) |
		(options.hoistProperties === true ? 16 : 0) |
		(options.shadowRootMode === true ? 32 : 0) |
		(wasmReady ? 64 : 0)
	);
}

function storeScopedCSSCache(
	cacheKey: string,
	optsKey: string,
	css: string,
	result: ScopedCSSResult,
	flags: number,
	prefix: string,
	htmlClass: string,
	bodyClass: string,
	baseUrl: string,
	simpleOpts: boolean,
): void {
	const bytes = estimateScopedCSSBytes(css, result);
	if (bytes > SCOPE_CSS_CACHE_MAX_BYTES) return;
	const existing = scopeCssCache.get(cacheKey);
	if (existing) {
		scopeCssCacheBytes -= existing.bytes;
		scopeCssCache.delete(cacheKey);
		if (scopeCssByText.get(existing.css) === existing) {
			scopeCssByText.delete(existing.css);
		}
	}
	if (
		scopeCssCache.size >= SCOPE_CSS_CACHE_MAX_ENTRIES ||
		scopeCssCacheBytes + bytes > SCOPE_CSS_CACHE_MAX_BYTES
	) {
		const targetDrop =
			scopeCssCache.size >= SCOPE_CSS_CACHE_MAX_ENTRIES
				? Math.max(1, SCOPE_CSS_CACHE_MAX_ENTRIES >> 3)
				: 1;
		let dropped = 0;
		for (const [oldestKey, oldest] of scopeCssCache) {
			if (
				dropped >= targetDrop &&
				scopeCssCache.size < SCOPE_CSS_CACHE_MAX_ENTRIES &&
				scopeCssCacheBytes + bytes <= SCOPE_CSS_CACHE_MAX_BYTES
			) {
				break;
			}
			scopeCssCache.delete(oldestKey);
			if (scopeCssByText.get(oldest.css) === oldest) {
				scopeCssByText.delete(oldest.css);
			}
			scopeCssCacheBytes = Math.max(0, scopeCssCacheBytes - oldest.bytes);
			scopeCssCacheEvictions += 1;
			dropped += 1;
		}
	}
	const rulesDesc = Object.getOwnPropertyDescriptor(result, 'rules');
	const rulesGetterDesc = rulesDesc?.get ? rulesDesc : undefined;
	const entry: ScopeCSSCacheEntry = {
		css,
		optsKey,
		flags,
		prefix,
		htmlClass,
		bodyClass,
		baseUrl,
		simpleOpts,
		cacheKey,
		result: cloneScopedCSSResult(result, undefined, undefined, rulesGetterDesc),
		bytes,
		rulesGetterDesc,
	};
	scopeCssCache.set(cacheKey, entry);
	scopeCssByText.set(css, entry);
	scopeCssMruKey = cacheKey;
	scopeCssCacheBytes += bytes;
}

export function scopeCSS(
	css: string,
	options: ScopeCSSOptions,
): ScopedCSSResult {
	const prefix = makeSafeCssPrefix(options.instanceId);
	// Custom URL resolvers may carry side effects (e.g. collecting pending blob
	// URLs) when the stylesheet contains `url(...)`, `image-set(...)`, or `@import`.
	// Sheets without URL references never invoke the resolver and are always safe
	// to cache; sharedKeyframes/sharedFonts are fingerprinted in the cache key and
	// merged back into the caller's maps on hit.
	const hasCustomUrlResolver = Boolean(
		options.resolveUrl || options.resolveFontUrl,
	);
	const canCache =
		css.length <= SCOPE_CSS_CACHE_MAX_BYTES / 2 &&
		(!hasCustomUrlResolver ||
			(!URL_FUNC_RE.test(css) && !IMPORT_AT_RE.test(css)));
	let cacheKey: string | null = null;
	let optsKey: string | null = null;
	let wasmReadyAtLookup = false;
	let lookupFlags = 0;
	let lookupHtmlClass = 'vdom-html';
	let lookupBodyClass = 'vdom-body';
	let lookupBaseUrl = '';
	let lookupSimpleOpts = false;
	if (canCache) {
		wasmReadyAtLookup = isScopedCssWasmReady();
		lookupFlags = scopeCssFlags(options, wasmReadyAtLookup);
		lookupHtmlClass = options.htmlClass ?? 'vdom-html';
		lookupBodyClass = options.bodyClass ?? 'vdom-body';
		lookupBaseUrl = options.baseUrl ?? '';
		lookupSimpleOpts =
			options.mediaEnv === undefined &&
			options.sharedKeyframes === undefined &&
			options.sharedFonts === undefined;
		const fast = scopeCssByText.get(css);
		if (fast && lookupSimpleOpts && fast.simpleOpts) {
			if (
				fast.flags === lookupFlags &&
				fast.prefix === prefix &&
				fast.htmlClass === lookupHtmlClass &&
				fast.bodyClass === lookupBodyClass &&
				fast.baseUrl === lookupBaseUrl
			) {
				scopeCssCacheHits += 1;
				if (scopeCssMruKey !== fast.cacheKey) {
					scopeCssCache.delete(fast.cacheKey);
					scopeCssCache.set(fast.cacheKey, fast);
					scopeCssMruKey = fast.cacheKey;
				}
				return cloneScopedCSSResult(fast.result);
			}
		}
		optsKey = buildScopeCssOptsKey(prefix, options, wasmReadyAtLookup);
		if (fast && fast.optsKey === optsKey) {
			scopeCssCacheHits += 1;
			if (scopeCssMruKey !== fast.cacheKey) {
				scopeCssCache.delete(fast.cacheKey);
				scopeCssCache.set(fast.cacheKey, fast);
				scopeCssMruKey = fast.cacheKey;
			}
			return cloneScopedCSSResult(
				fast.result,
				options.sharedKeyframes,
				options.sharedFonts,
				fast.rulesGetterDesc,
			);
		}
		cacheKey = `${hashCssFnv1aPair(css)}|${optsKey}`;
		const cached = scopeCssCache.get(cacheKey);
		if (cached && cached.css === css && cached.optsKey === optsKey) {
			scopeCssCacheHits += 1;
			scopeCssByText.set(css, cached);
			if (scopeCssMruKey !== cacheKey) {
				scopeCssCache.delete(cacheKey);
				scopeCssCache.set(cacheKey, cached);
				scopeCssMruKey = cacheKey;
			}
			return cloneScopedCSSResult(
				cached.result,
				options.sharedKeyframes,
				options.sharedFonts,
				cached.rulesGetterDesc,
			);
		}
		scopeCssCacheMisses += 1;
	}
	const shadowRootMode = options.shadowRootMode === true;
	const wasmResult = scopeCssWithWasm(
		css,
		options,
		prefix,
		defaultResolveUrl,
		isUnsafeCssUrl,
		parseStylesheet,
	);
	if (wasmResult !== null) {
		if (cacheKey !== null && optsKey !== null) {
			const wasmReadyNow = isScopedCssWasmReady();
			const storeOptsKey =
				wasmReadyNow === wasmReadyAtLookup
					? optsKey
					: buildScopeCssOptsKey(prefix, options, wasmReadyNow);
			const storeKey =
				wasmReadyNow === wasmReadyAtLookup
					? cacheKey
					: buildScopeCssCacheKey(css, prefix, options, wasmReadyNow);
			storeScopedCSSCache(
				storeKey,
				storeOptsKey,
				css,
				wasmResult,
				wasmReadyNow === wasmReadyAtLookup
					? lookupFlags
					: scopeCssFlags(options, wasmReadyNow),
				prefix,
				lookupHtmlClass,
				lookupBodyClass,
				lookupBaseUrl,
				lookupSimpleOpts,
			);
		}
		return wasmResult;
	}
	const namespaceCustomProps = options.namespaceCustomProps === true;
	const scopeViewportUnits = options.scopeViewportUnits === true;
	const scopeRemUnits = options.scopeRemUnits !== false;
	const hoistFontFaces = options.hoistFontFaces === true;
	const hoistProperties = options.hoistProperties === true;
	const rules = parseStylesheet(css);
	const imports: string[] = [];
	const fontFaceChunks: string[] = [];
	const propertyChunks: string[] = [];
	const keyframes = options.sharedKeyframes ?? new Map<string, string>();
	const fonts = options.sharedFonts ?? new Map<string, string>();
	const htmlClass = options.htmlClass ?? 'vdom-html';
	const bodyClass = options.bodyClass ?? 'vdom-body';
	const resolver = options.resolveUrl ?? defaultResolveUrl;
	const fontResolver = options.resolveFontUrl ?? resolver;

	// First pass: collect @keyframes, @font-face names, and @import URLs.
	function collectNames(list: CSSRuleNode[]): void {
		for (let idx = 0; idx < list.length; idx++) {
			const rule = list[idx];
			if (rule.type === 'at-rule') {
				if (rule.name === 'import') {
					const rawUrl = extractImportUrl(rule.prelude);
					if (rawUrl && !isUnsafeCssUrl(rawUrl)) {
						const resolved = resolver(rawUrl, options.baseUrl);
						if (!isUnsafeCssUrl(resolved)) imports.push(resolved);
					}
				} else if (
					rule.name === 'keyframes' ||
					rule.name === '-webkit-keyframes'
				) {
					const name = unquoteFontFamily(rule.prelude);
					if (name) {
						keyframes.set(name, `${prefix}-${name}`);
					}
				} else if (rule.name === 'font-face' && rule.declarations) {
					for (let di = 0; di < rule.declarations.length; di++) {
						const d = rule.declarations[di];
						if (d.property === 'font-family') {
							const family = unquoteFontFamily(d.value);
							if (family) {
								fonts.set(family.toLowerCase(), `${prefix}-${family}`);
							}
						}
					}
				} else if (rule.block) {
					collectNames(rule.block);
				}
			} else if (rule.nestedRules) {
				collectNames(rule.nestedRules);
			}
		}
	}
	collectNames(rules);

	const hasKeyframes = keyframes.size > 0;
	const hasFonts = fonts.size > 0;
	const mediaEnv = options.mediaEnv;
	let hasMediaRules = false;

	function emitDecls(
		decls: CSSDeclaration[],
		emitRootRemInline = false,
		outRootRemDecls?: string[],
	): string {
		let out = '';
		for (let di = 0; di < decls.length; di++) {
			const d = decls[di];
			const prop = d.property;
			const isCustomProp =
				prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45;
			const property =
				namespaceCustomProps && isCustomProp
					? namespaceCustomPropertyName(prop, prefix)
					: prop;
			let value = d.value;
			let hasParen = value.indexOf('(') >= 0;
			if (
				!hasMediaRules &&
				value.length >= 12 &&
				value.indexOf('-') >= 0 &&
				hasParen &&
				LIGHT_DARK_FUNC_RE.test(value)
			) {
				hasMediaRules = true;
			}
			if (prop === 'color-scheme') {
				const dual = resolveColorSchemeDual(
					value,
					mediaEnv ? mediaEnv.colorScheme === 'dark' : null,
				);
				if (dual.isDual) {
					hasMediaRules = true;
					value = dual.value;
					hasParen = value.indexOf('(') >= 0;
				}
			}
			if (hasParen) {
				if (URL_OR_ESC_RE.test(value)) {
					value = rewriteCssUrls(value, options.baseUrl, resolver);
				}
				if (namespaceCustomProps && value.indexOf('--') >= 0) {
					value = namespaceCustomPropertiesInValue(value, prefix);
				}
			}
			if (scopeViewportUnits && VIEWPORT_UNIT_HINT_RE.test(value)) {
				value = scopeViewportUnitsInValue(value);
			}
			let rootRemDecl = '';
			if (
				scopeRemUnits &&
				(emitRootRemInline || outRootRemDecls) &&
				(prop === 'font-size' || prop === 'font')
			) {
				const rawFs =
					prop === 'font-size' ? value : extractFontSizeFromShorthand(value);
				if (rawFs) {
					const resolvedRem = resolveRootFontSizeForRem(rawFs);
					if (resolvedRem) {
						rootRemDecl = d.important
							? `--vdom-rem: ${resolvedRem} !important;`
							: `--vdom-rem: ${resolvedRem};`;
					}
				}
			}
			if (scopeRemUnits && value.length >= 4 && REM_UNIT_HINT_RE.test(value)) {
				value = scopeRemUnitsInValue(value);
			}
			if (
				hasKeyframes &&
				(prop === 'animation' ||
					prop === 'animation-name' ||
					prop === '-webkit-animation' ||
					prop === '-webkit-animation-name')
			) {
				value = rewriteAnimationValue(value, keyframes);
			} else if (hasFonts && prop === 'font-family') {
				value = rewriteFontFamilyValue(value, fonts);
			} else if (hasFonts && prop === 'font') {
				value = rewriteFontShorthandValue(value, fonts);
			} else if (hasFonts && isCustomProp && FONT_CUSTOM_PROP_RE.test(prop)) {
				value = rewriteFontFamilyValue(value, fonts);
			}
			if (out.length > 0) out += ' ';
			out += d.important
				? `${property}: ${value} !important;`
				: `${property}: ${value};`;
			if (rootRemDecl) {
				if (emitRootRemInline) {
					out += ` ${rootRemDecl}`;
				} else if (outRootRemDecls) {
					outRootRemDecls.push(rootRemDecl);
				}
			}
		}
		return out;
	}

	// Second pass: rewrite selectors, URLs, animation names, and font families.
	function emitRules(
		list: CSSRuleNode[],
		inheritedRootRemInline = false,
		inheritedRootSelectors?: string[],
		inheritedRootRemDecls?: string[],
	): string {
		let out = '';
		for (let idx = 0; idx < list.length; idx++) {
			const rule = list[idx];
			if (rule.type === 'style') {
				const scopedSelector = shadowRootMode
					? remapShadowRootSelector(rule.selectorText, htmlClass, bodyClass)
					: remapRootSelector(rule.selectorText, htmlClass, bodyClass);
				const rootInfo =
					scopeRemUnits && !shadowRootMode
						? classifyRootSelectors(scopedSelector, htmlClass)
						: NO_ROOT_SELECTORS;
				const needExtra =
					!rootInfo.allRoot && rootInfo.rootSelectors.length > 0;
				const extraRootRemDecls: string[] | undefined = needExtra
					? []
					: undefined;
				const declStr = emitDecls(
					rule.declarations,
					rootInfo.allRoot,
					extraRootRemDecls,
				);
				const nestedStr =
					rule.nestedRules && rule.nestedRules.length > 0
						? emitRules(
								rule.nestedRules,
								rootInfo.allRoot,
								needExtra ? rootInfo.rootSelectors : undefined,
								extraRootRemDecls,
							)
						: '';
				let line: string;
				if (declStr && nestedStr) {
					line = `${scopedSelector} { ${declStr} ${nestedStr} }`;
				} else if (nestedStr) {
					line = `${scopedSelector} { ${nestedStr} }`;
				} else {
					line = `${scopedSelector} { ${declStr} }`;
				}
				out = out ? `${out}\n${line}` : line;
				if (extraRootRemDecls && extraRootRemDecls.length > 0) {
					let selStr = rootInfo.rootSelectors.length
						? rootInfo.rootSelectors[0]
						: '';
					for (let k = 1; k < rootInfo.rootSelectors.length; k++) {
						selStr += ', ' + rootInfo.rootSelectors[k];
					}
					let declStrExtra = extraRootRemDecls[0];
					for (let k = 1; k < extraRootRemDecls.length; k++) {
						declStrExtra += ' ' + extraRootRemDecls[k];
					}
					out += `\n${selStr} { ${declStrExtra} }`;
				}
			} else if (rule.name === 'import') {
				// @import rules are resolved through the virtual network, never left raw.
				continue;
			} else if (
				rule.name === 'keyframes' ||
				rule.name === '-webkit-keyframes'
			) {
				const rawName = unquoteFontFamily(rule.prelude);
				const mapped = keyframes.get(rawName) ?? rawName;
				let rawBlock = rewriteCssUrls(
					rule.rawBlock ?? '',
					options.baseUrl,
					resolver,
				);
				if (
					rawBlock.length >= 12 &&
					rawBlock.indexOf('(') >= 0 &&
					rawBlock.indexOf('-') >= 0 &&
					LIGHT_DARK_FUNC_RE.test(rawBlock)
				) {
					hasMediaRules = true;
				}
				if (namespaceCustomProps) {
					rawBlock = namespaceCustomPropertiesInKeyframesBlock(
						rawBlock,
						prefix,
					);
				}
				if (scopeViewportUnits) {
					rawBlock = scopeViewportUnitsInValue(rawBlock);
				}
				if (scopeRemUnits) {
					rawBlock = scopeRemUnitsInValue(rawBlock);
				}
				const line = `@${rule.name} ${formatKeyframeName(mapped)} { ${rawBlock} }`;
				out = out ? `${out}\n${line}` : line;
			} else if (rule.name === 'font-face' && rule.declarations) {
				const decls = rule.declarations;
				let declStr = '';
				let lastSrcIndex = -1;
				for (let di = 0; di < decls.length; di++) {
					if (decls[di].property === 'src') lastSrcIndex = di;
				}
				for (let di = 0; di < decls.length; di++) {
					const d = decls[di];
					if (d.property === 'src') {
						// Drop earlier IE-only .eot fallback `src:` declarations when a
						// later `src:` declaration exists (Paul Irish bulletproof syntax).
						if (
							di < lastSrcIndex &&
							/\.eot(?:[?#)'"\s]|$)/i.test(d.value) &&
							!/\.woff2?(?:[?#)'"\s]|$)/i.test(d.value)
						) {
							continue;
						}
						const pruned = pruneLegacyFontFaceSrc(d.value);
						if (!pruned) continue;
						const value = rewriteCssUrls(pruned, options.baseUrl, fontResolver);
						const part = d.important
							? `src: ${value} !important;`
							: `src: ${value};`;
						declStr = declStr ? `${declStr} ${part}` : part;
						continue;
					}
					let value = rewriteCssUrls(d.value, options.baseUrl, fontResolver);
					if (d.property === 'font-family') {
						const family = unquoteFontFamily(value);
						const mapped = fonts.get(family) ?? fonts.get(family.toLowerCase());
						if (mapped) value = `"${mapped}"`;
					}
					const part = d.important
						? `${d.property}: ${value} !important;`
						: `${d.property}: ${value};`;
					declStr = declStr ? `${declStr} ${part}` : part;
				}
				const fontRule = `@font-face { ${declStr} }`;
				fontFaceChunks.push(fontRule);
				if (!hoistFontFaces) {
					out = out ? `${out}\n${fontRule}` : fontRule;
				}
			} else if (rule.name === 'media' && (rule.block || rule.declarations)) {
				hasMediaRules = true;
				if (mediaEnv) {
					if (!evaluateMediaQuery(rule.prelude, mediaEnv)) {
						continue;
					}
					const declStr = rule.declarations
						? emitDecls(
								rule.declarations,
								inheritedRootRemInline,
								inheritedRootRemDecls,
							)
						: '';
					const innerCss = rule.block
						? emitRules(
								rule.block,
								inheritedRootRemInline,
								inheritedRootSelectors,
								inheritedRootRemDecls,
							)
						: '';
					const body =
						declStr && innerCss
							? `${declStr} ${innerCss}`
							: declStr || innerCss;
					if (body) out = out ? `${out}\n${body}` : body;
				} else {
					const localExtraRem: string[] = [];
					const declStr = rule.declarations
						? emitDecls(
								rule.declarations,
								inheritedRootRemInline,
								inheritedRootSelectors ? localExtraRem : undefined,
							)
						: '';
					const innerCss = rule.block
						? emitRules(
								rule.block,
								inheritedRootRemInline,
								inheritedRootSelectors,
								inheritedRootSelectors ? localExtraRem : undefined,
							)
						: '';
					let body =
						declStr && innerCss
							? `${declStr} ${innerCss}`
							: declStr || innerCss;
					if (localExtraRem.length > 0 && inheritedRootSelectors) {
						let selStr = inheritedRootSelectors.length
							? inheritedRootSelectors[0]
							: '';
						for (let k = 1; k < inheritedRootSelectors.length; k++) {
							selStr += ', ' + inheritedRootSelectors[k];
						}
						let declStrExtra = localExtraRem[0];
						for (let k = 1; k < localExtraRem.length; k++) {
							declStrExtra += ' ' + localExtraRem[k];
						}
						const extraRule = `${selStr} { ${declStrExtra} }`;
						body = body ? `${body} ${extraRule}` : extraRule;
					}
					const head = rule.prelude
						? `@${rule.name} ${rule.prelude}`
						: `@${rule.name}`;
					const line = `${head} { ${body} }`;
					out = out ? `${out}\n${line}` : line;
				}
			} else if (rule.block || rule.declarations) {
				const prelude =
					rule.name === 'scope' && rule.prelude
						? remapScopePrelude(rule.prelude, htmlClass, bodyClass)
						: rule.name === 'container' && namespaceCustomProps && rule.prelude
							? namespaceCustomPropertiesInContainerPrelude(
									rule.prelude,
									prefix,
								)
							: rule.prelude;
				const localExtraRem: string[] = [];
				const declStr = rule.declarations
					? emitDecls(
							rule.declarations,
							inheritedRootRemInline,
							inheritedRootSelectors ? localExtraRem : undefined,
						)
					: '';
				const innerCss = rule.block
					? emitRules(
							rule.block,
							inheritedRootRemInline,
							inheritedRootSelectors,
							inheritedRootSelectors ? localExtraRem : undefined,
						)
					: '';
				let body =
					declStr && innerCss ? `${declStr} ${innerCss}` : declStr || innerCss;
				if (localExtraRem.length > 0 && inheritedRootSelectors) {
					let selStr = inheritedRootSelectors.length
						? inheritedRootSelectors[0]
						: '';
					for (let k = 1; k < inheritedRootSelectors.length; k++) {
						selStr += ', ' + inheritedRootSelectors[k];
					}
					let declStrExtra = localExtraRem[0];
					for (let k = 1; k < localExtraRem.length; k++) {
						declStrExtra += ' ' + localExtraRem[k];
					}
					const extraRule = `${selStr} { ${declStrExtra} }`;
					body = body ? `${body} ${extraRule}` : extraRule;
				}
				const head = prelude ? `@${rule.name} ${prelude}` : `@${rule.name}`;
				const line = `${head} { ${body} }`;
				out = out ? `${out}\n${line}` : line;
			} else if (rule.rawBlock !== null) {
				let trimmedPrelude = rule.prelude.trim();
				if (
					namespaceCustomProps &&
					rule.name === 'property' &&
					trimmedPrelude.length >= 2 &&
					trimmedPrelude.charCodeAt(0) === 45 &&
					trimmedPrelude.charCodeAt(1) === 45
				) {
					trimmedPrelude = namespaceCustomPropertyName(trimmedPrelude, prefix);
				}
				let rawBlock = rewriteCssUrls(rule.rawBlock, options.baseUrl, resolver);
				if (namespaceCustomProps) {
					rawBlock = namespaceCustomPropertiesInValue(rawBlock, prefix);
				}
				if (scopeViewportUnits) {
					rawBlock = scopeViewportUnitsInValue(rawBlock);
				}
				const atRuleCss = trimmedPrelude
					? `@${rule.name} ${trimmedPrelude} { ${rawBlock} }`
					: `@${rule.name} { ${rawBlock} }`;
				if (rule.name === 'property') {
					propertyChunks.push(atRuleCss);
					if (!hoistProperties) {
						out = out ? `${out}\n${atRuleCss}` : atRuleCss;
					}
				} else {
					out = out ? `${out}\n${atRuleCss}` : atRuleCss;
				}
			} else {
				const line = `@${rule.name} ${rule.prelude};`;
				out = out ? `${out}\n${line}` : line;
			}
		}
		return out;
	}

	const rawCss = emitRules(rules);
	const escapedCss = escapeClosingStyle(rawCss);
	let rawFontFacesCss = '';
	const ffLen = fontFaceChunks.length;
	if (ffLen > 0) {
		rawFontFacesCss = fontFaceChunks[0];
		for (let i = 1; i < ffLen; i++) {
			rawFontFacesCss += '\n' + fontFaceChunks[i];
		}
	}
	const escapedFontFacesCss = escapeClosingStyle(rawFontFacesCss);
	let rawPropertiesCss = '';
	const prLen = propertyChunks.length;
	if (prLen > 0) {
		rawPropertiesCss = propertyChunks[0];
		for (let i = 1; i < prLen; i++) {
			rawPropertiesCss += '\n' + propertyChunks[i];
		}
	}
	const escapedPropertiesCss = escapeClosingStyle(rawPropertiesCss);

	const result: ScopedCSSResult = {
		css: escapedCss,
		fontFacesCss: escapedFontFacesCss,
		propertiesCss: escapedPropertiesCss,
		rules,
		imports,
		keyframes,
		fonts,
		hasMediaRules,
	};
	if (cacheKey !== null && optsKey !== null) {
		storeScopedCSSCache(
			cacheKey,
			optsKey,
			css,
			result,
			lookupFlags,
			prefix,
			lookupHtmlClass,
			lookupBodyClass,
			lookupBaseUrl,
			lookupSimpleOpts,
		);
	}
	return result;
}

export interface HostResetCSSOptions {
	rootClass?: string;
	htmlClass?: string;
	bodyClass?: string;
	colorScheme?: 'light' | 'dark' | 'inherit' | 'normal';
}

export function buildHostResetCSS(
	options: HostResetCSSOptions | null = {},
): string {
	const opts = options ?? {};
	const rootClass = opts.rootClass ?? 'stomp-root';
	const htmlClass = opts.htmlClass ?? 'vdom-html';
	const bodyClass = opts.bodyClass ?? 'vdom-body';
	const colorScheme = opts.colorScheme ?? 'light';
	return `:host { all: initial; color-scheme: ${colorScheme}; display: block; width: 100%; height: 100%; box-sizing: border-box; contain: layout style paint; isolation: isolate; --vdom-rem: 16px; }
.${rootClass}-container { display: block; position: relative; width: 100%; height: 100%; box-sizing: border-box; margin: 0; padding: 0; border: 0; overflow: clip; container-type: size; }
.${rootClass} { display: block; position: relative; width: 100%; height: 100%; box-sizing: border-box; overflow: auto; isolation: isolate; }
[data-stomp-child-viewport] { color: initial; font: initial; line-height: initial; letter-spacing: initial; word-spacing: initial; text-align: initial; text-indent: initial; text-transform: initial; white-space: initial; direction: initial; visibility: initial; cursor: initial; }
.${htmlClass}[data-vdom-overflow-propagated], .${bodyClass}[data-vdom-overflow-propagated] { overflow: visible !important; }
.${htmlClass}[data-vdom-bg-propagated], .${bodyClass}[data-vdom-bg-propagated] { background: none !important; }
@layer stomp-reset {
.${htmlClass} { display: flow-root; box-sizing: border-box; width: 100%; min-height: 100%; margin: 0; padding: 0; color: CanvasText; }
.${bodyClass} { display: block; box-sizing: border-box; width: auto; height: auto; }
:where([hidden]:not([hidden="until-found" i])) { display: none; }
}`;
}

function splitTopLevelByComma(input: string): string[] {
	if (input.indexOf(',') < 0) return [input];
	const out: string[] = [];
	let depth = 0;
	let quote = 0;
	let start = 0;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < input.length) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) quote = c;
		else if (c === 40) depth++;
		else if (c === 41 && depth > 0) depth--;
		else if (c === 44 && depth === 0) {
			out.push(input.slice(start, i));
			start = i + 1;
		}
	}
	out.push(input.slice(start));
	return out;
}

function splitTopLevelByKeyword(
	input: string,
	keyword: 'and' | 'or',
): string[] {
	const out: string[] = [];
	const kwLen = keyword.length;
	let depth = 0;
	let start = 0;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		if (c === 40) {
			depth++;
			continue;
		}
		if (c === 41) {
			if (depth > 0) depth--;
			continue;
		}
		if (depth !== 0) continue;
		if (
			i + kwLen <= input.length &&
			input.slice(i, i + kwLen) === keyword &&
			(i === 0 ||
				isCssSpaceCode(input.charCodeAt(i - 1)) ||
				input.charCodeAt(i - 1) === 41) &&
			(i + kwLen === input.length ||
				isCssSpaceCode(input.charCodeAt(i + kwLen)) ||
				input.charCodeAt(i + kwLen) === 40)
		) {
			out.push(input.slice(start, i));
			start = i + kwLen;
			i += kwLen - 1;
		}
	}
	out.push(input.slice(start));
	return out;
}

function stripOuterParens(input: string): string | null {
	const s = input.trim();
	if (
		s.length < 2 ||
		s.charCodeAt(0) !== 40 ||
		s.charCodeAt(s.length - 1) !== 41
	) {
		return null;
	}
	let depth = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 40) depth++;
		else if (c === 41) {
			depth--;
			if (depth === 0 && i < s.length - 1) return null;
		}
	}
	return depth === 0 ? s.slice(1, -1).trim() : null;
}

function parseCalcExpr(input: string): number | null {
	let pos = 0;
	const len = input.length;

	const skipWs = () => {
		while (pos < len && isCssSpaceCode(input.charCodeAt(pos))) pos++;
	};

	const parseAddSub = (): number | null => {
		let left = parseMulDiv();
		if (left === null) return null;
		while (true) {
			skipWs();
			if (pos >= len) break;
			const op = input.charCodeAt(pos);
			if (op === 43 || op === 45) {
				pos++;
				const right = parseMulDiv();
				if (right === null) return null;
				left = op === 43 ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseMulDiv = (): number | null => {
		let left = parseUnary();
		if (left === null) return null;
		while (true) {
			skipWs();
			if (pos >= len) break;
			const op = input.charCodeAt(pos);
			if (op === 42 || op === 47) {
				pos++;
				const right = parseUnary();
				if (right === null) return null;
				if (op === 47) {
					if (right === 0 || !Number.isFinite(right)) return null;
					left /= right;
				} else {
					left *= right;
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseUnary = (): number | null => {
		skipWs();
		if (pos < len) {
			const c = input.charCodeAt(pos);
			if (c === 43) {
				pos++;
				return parseUnary();
			}
			if (c === 45) {
				pos++;
				const v = parseUnary();
				return v === null ? null : -v;
			}
		}
		return parsePrimary();
	};

	const parsePrimary = (): number | null => {
		skipWs();
		if (pos >= len) return null;
		if (input.charCodeAt(pos) === 40) {
			pos++;
			const val = parseAddSub();
			if (val === null) return null;
			skipWs();
			if (pos < len && input.charCodeAt(pos) === 41) {
				pos++;
				return val;
			}
			return null;
		}
		const fnStart = pos;
		while (pos < len && isAsciiAlphaCode(input.charCodeAt(pos))) pos++;
		if (pos > fnStart) {
			const fnName = input.slice(fnStart, pos);
			if (pos < len && input.charCodeAt(pos) === 40) {
				pos++;
				const args: number[] = [];
				while (true) {
					const a = parseAddSub();
					if (a === null) return null;
					args.push(a);
					skipWs();
					if (pos >= len) return null;
					const ch = input.charCodeAt(pos);
					if (ch === 44) {
						pos++;
						continue;
					}
					if (ch === 41) {
						pos++;
						break;
					}
					return null;
				}
				let val: number;
				if (fnName === 'calc' && args.length === 1) val = args[0];
				else if (fnName === 'min' && args.length > 0) {
					val = args[0];
					for (let i = 1; i < args.length; i++) val = Math.min(val, args[i]);
				} else if (fnName === 'max' && args.length > 0) {
					val = args[0];
					for (let i = 1; i < args.length; i++) val = Math.max(val, args[i]);
				} else if (fnName === 'clamp' && args.length === 3) {
					val = Math.max(args[0], Math.min(args[1], args[2]));
				} else return null;
				return Number.isFinite(val) ? val : null;
			}
			return null;
		}

		const numStart = pos;
		let intVal = 0;
		let fracVal = 0;
		let fracScale = 1;
		let digits = 0;
		while (pos < len) {
			const dc = input.charCodeAt(pos);
			if (dc < 48 || dc > 57) break;
			if (digits < 15) intVal = intVal * 10 + (dc - 48);
			digits++;
			pos++;
		}
		const hasInt = pos > numStart;
		let hasFrac = false;
		if (pos < len && input.charCodeAt(pos) === 46) {
			const fstart = pos + 1;
			let k = fstart;
			while (k < len) {
				const dc = input.charCodeAt(k);
				if (dc < 48 || dc > 57) break;
				if (digits < 15) {
					fracVal = fracVal * 10 + (dc - 48);
					fracScale *= 10;
				}
				digits++;
				k++;
			}
			if (k > fstart) {
				hasFrac = true;
				pos = k;
			}
		}
		if (!hasInt && !hasFrac) return null;
		const num =
			digits <= 15
				? hasFrac
					? intVal + fracVal / fracScale
					: intVal
				: Number.parseFloat(input.slice(numStart, pos));
		if (!Number.isFinite(num)) return null;
		const unitStart = pos;
		while (pos < len && isAsciiAlphaCode(input.charCodeAt(pos))) pos++;
		const uLen = pos - unitStart;
		let factor: number;
		if (uLen === 0) factor = 1;
		else if (uLen === 2) {
			const u0 = input.charCodeAt(unitStart) | 32;
			const u1 = input.charCodeAt(unitStart + 1) | 32;
			if (u0 === 112 && u1 === 120) factor = 1;
			else if ((u0 === 101 && u1 === 109) || (u0 === 112 && u1 === 99))
				factor = 16;
			else if (u0 === 99 && u1 === 104) factor = 8;
			else if (u0 === 112 && u1 === 116) factor = 96 / 72;
			else if (u0 === 105 && u1 === 110) factor = 96;
			else if (u0 === 99 && u1 === 109) factor = 96 / 2.54;
			else if (u0 === 109 && u1 === 109) factor = 96 / 25.4;
			else return null;
		} else if (
			uLen === 3 &&
			(input.charCodeAt(unitStart) | 32) === 114 &&
			(input.charCodeAt(unitStart + 1) | 32) === 101 &&
			(input.charCodeAt(unitStart + 2) | 32) === 109
		) {
			factor = 16;
		} else return null;
		const val = num * factor;
		return Number.isFinite(val) ? val : null;
	};

	const val = parseAddSub();
	if (val === null) return null;
	skipWs();
	return pos === len && Number.isFinite(val) ? val : null;
}

function parseMediaLengthPx(raw: string): number | null {
	const s = raw.trim().toLowerCase();
	if (s === '0') return 0;
	const len = s.length;
	if (len === 0) return null;
	if (len >= 5 && s.charCodeAt(len - 1) === 41) {
		const f0 = s.charCodeAt(0);
		if (
			(f0 === 99 && (s.startsWith('calc(') || s.startsWith('clamp('))) ||
			(f0 === 109 && (s.startsWith('min(') || s.startsWith('max(')))
		) {
			return parseCalcExpr(s);
		}
	}
	let i = 0;
	let sign = 1;
	if (s.charCodeAt(0) === 45) {
		sign = -1;
		i = 1;
		if (i >= len) return null;
	}
	const intStart = i;
	let intVal = 0;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intVal = intVal * 10 + (c - 48);
			i++;
		} else {
			break;
		}
	}
	const hasInt = i > intStart;
	let fracVal = 0;
	let fracScale = 1;
	if (i < len && s.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < len) {
			const c = s.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				fracVal = fracVal * 10 + (c - 48);
				fracScale *= 10;
				i++;
			} else {
				break;
			}
		}
		if (i === fracStart) return null;
	} else if (!hasInt) {
		return null;
	}
	const num =
		i > 15
			? Number.parseFloat(s.slice(0, i))
			: sign * (intVal + fracVal / fracScale);
	const rem = len - i;
	if (rem === 0) {
		return Number.isFinite(num) ? num : null;
	}
	if (rem === 2) {
		const u0 = s.charCodeAt(i) | 32;
		const u1 = s.charCodeAt(i + 1) | 32;
		if (!Number.isFinite(num)) return null;
		if (u0 === 112 && u1 === 120) return num;
		if (u0 === 101 && u1 === 109) return num * 16;
		if (u0 === 99 && u1 === 104) return num * 8;
		if (u0 === 112 && u1 === 116) return (num * 96) / 72;
		if (u0 === 112 && u1 === 99) return num * 16;
		if (u0 === 105 && u1 === 110) return num * 96;
		if (u0 === 99 && u1 === 109) return (num * 96) / 2.54;
		if (u0 === 109 && u1 === 109) return (num * 96) / 25.4;
		return null;
	}
	if (
		rem === 3 &&
		(s.charCodeAt(i) | 32) === 114 &&
		(s.charCodeAt(i + 1) | 32) === 101 &&
		(s.charCodeAt(i + 2) | 32) === 109
	) {
		return Number.isFinite(num) ? num * 16 : null;
	}
	return null;
}

function parseUnsignedDecimalRange(
	s: string,
	start: number,
	end: number,
): number {
	let i = start;
	let intVal = 0;
	while (i < end) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intVal = intVal * 10 + (c - 48);
			i++;
		} else {
			break;
		}
	}
	if (i === start) return Number.NaN;
	let fracVal = 0;
	let fracScale = 1;
	if (i < end) {
		if (s.charCodeAt(i) !== 46) return Number.NaN;
		i++;
		const fracStart = i;
		while (i < end) {
			const c = s.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				fracVal = fracVal * 10 + (c - 48);
				fracScale *= 10;
				i++;
			} else {
				break;
			}
		}
		if (i === fracStart || i !== end) return Number.NaN;
	}
	if (end - start > 15) return Number.parseFloat(s.slice(start, end));
	return intVal + fracVal / fracScale;
}

function parseMediaRatio(raw: string): number | null {
	const s = raw.trim();
	const len = s.length;
	if (len === 0) return null;
	const slashIdx = s.indexOf('/');
	if (slashIdx >= 0) {
		let leftEnd = slashIdx;
		while (leftEnd > 0) {
			const c = s.charCodeAt(leftEnd - 1);
			if (c === 32 || (c >= 9 && c <= 13)) leftEnd--;
			else if (c > 127 && /\s/.test(s[leftEnd - 1])) leftEnd--;
			else break;
		}
		let rightStart = slashIdx + 1;
		while (rightStart < len) {
			const c = s.charCodeAt(rightStart);
			if (c === 32 || (c >= 9 && c <= 13)) rightStart++;
			else if (c > 127 && /\s/.test(s[rightStart])) rightStart++;
			else break;
		}
		const num = parseUnsignedDecimalRange(s, 0, leftEnd);
		const den = parseUnsignedDecimalRange(s, rightStart, len);
		if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
			return num / den;
		}
		return null;
	}
	const num = parseUnsignedDecimalRange(s, 0, len);
	return Number.isFinite(num) && num >= 0 ? num : null;
}

function parseMediaResolutionDppx(
	raw: string,
	allowUnitless = false,
): number | null {
	const s = raw.trim();
	const len = s.length;
	if (len === 0) return null;
	let i = 0;
	let intVal = 0;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intVal = intVal * 10 + (c - 48);
			i++;
		} else {
			break;
		}
	}
	const hasInt = i > 0;
	let fracVal = 0;
	let fracScale = 1;
	if (i < len && s.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < len) {
			const c = s.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				fracVal = fracVal * 10 + (c - 48);
				fracScale *= 10;
				i++;
			} else {
				break;
			}
		}
		if (i === fracStart) return null;
	} else if (!hasInt) {
		return null;
	}
	const num =
		i > 15 ? Number.parseFloat(s.slice(0, i)) : intVal + fracVal / fracScale;
	const rem = len - i;
	if (rem === 0) {
		if (!allowUnitless) return null;
		return Number.isFinite(num) && num >= 0 ? num : null;
	}
	if (rem === 1 && (s.charCodeAt(i) | 32) === 120) {
		return Number.isFinite(num) && num >= 0 ? num : null;
	}
	if (
		rem === 3 &&
		(s.charCodeAt(i) | 32) === 100 &&
		(s.charCodeAt(i + 1) | 32) === 112 &&
		(s.charCodeAt(i + 2) | 32) === 105
	) {
		return Number.isFinite(num) && num >= 0 ? num / 96 : null;
	}
	if (
		rem === 4 &&
		(s.charCodeAt(i) | 32) === 100 &&
		(s.charCodeAt(i + 1) | 32) === 112
	) {
		const u2 = s.charCodeAt(i + 2) | 32;
		const u3 = s.charCodeAt(i + 3) | 32;
		if (u2 === 112 && u3 === 120) {
			return Number.isFinite(num) && num >= 0 ? num : null;
		}
		if (u2 === 99 && u3 === 109) {
			const num = Number.parseFloat(s.slice(0, i));
			return Number.isFinite(num) && num >= 0 ? (num * 2.54) / 96 : null;
		}
	}
	return null;
}

function compareMediaNumbers(lhs: number, op: string, rhs: number): boolean {
	const eps = 1e-6;
	if (op === '<=') return lhs <= rhs + eps;
	if (op === '>=') return lhs + eps >= rhs;
	if (op === '<') return lhs < rhs - eps;
	if (op === '>') return lhs > rhs + eps;
	if (op === '=') return Math.abs(lhs - rhs) <= eps;
	return false;
}

function resolveRangeFeatureMetric(
	feature: string,
	rawValue: string,
	env: MediaQueryEnv,
): { actual: number; target: number } | null {
	const rawDpr = env.dpr ?? env.devicePixelRatio;
	const dpr = rawDpr !== undefined && rawDpr > 0 ? rawDpr : 1;
	if (feature === 'width' || feature === 'device-width') {
		const target = parseMediaLengthPx(rawValue);
		return target !== null ? { actual: env.width, target } : null;
	}
	if (feature === 'height' || feature === 'device-height') {
		const target = parseMediaLengthPx(rawValue);
		return target !== null ? { actual: env.height, target } : null;
	}
	if (feature === 'aspect-ratio' || feature === 'device-aspect-ratio') {
		const target = parseMediaRatio(rawValue);
		if (target === null || env.height <= 0) return null;
		return { actual: env.width / env.height, target };
	}
	if (feature === 'resolution') {
		const target = parseMediaResolutionDppx(rawValue, false);
		if (target === null) return null;
		return { actual: dpr, target };
	}
	if (feature === '-webkit-device-pixel-ratio') {
		const target = parseMediaResolutionDppx(rawValue, true);
		if (target === null) return null;
		return { actual: dpr, target };
	}
	if (feature === 'color') {
		const target = Number.parseFloat(rawValue);
		return Number.isFinite(target) ? { actual: 8, target } : null;
	}
	return null;
}

function stripLeadingMediaKeyword(
	s: string,
	kw: 'not' | 'only',
	allowParen: boolean,
): string | null {
	if (!s.startsWith(kw)) return null;
	if (s.length <= kw.length) return null;
	const next = s.charCodeAt(kw.length);
	if (isCssSpaceCode(next) || (allowParen && next === 40)) {
		return s.slice(kw.length).trim();
	}
	return null;
}

function hasTwoMediaAngleOps(s: string): boolean {
	let count = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 60 || c === 62) {
			count++;
			if (count === 2) return true;
		}
	}
	return false;
}

function isMediaFeatureCharCode(c: number): boolean {
	return (c >= 97 && c <= 122) || c === 45;
}

function hasNoMediaLineTerm(s: string, start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		const c = s.charCodeAt(i);
		if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) return false;
	}
	return true;
}

function parseLeftMediaRange(s: string): [string, string, string] | null {
	const len = s.length;
	let i = 0;
	while (i < len && isMediaFeatureCharCode(s.charCodeAt(i))) i++;
	if (i === 0) return null;
	const featEnd = i;
	while (i < len) {
		const c = s.charCodeAt(i);
		if (isCssSpaceCode(c)) i++;
		else if (c > 127 && /\s/.test(s[i])) i++;
		else break;
	}
	if (i >= len) return null;
	const op0 = s.charCodeAt(i);
	let op: string;
	if (op0 === 60 || op0 === 62) {
		if (i + 1 < len && s.charCodeAt(i + 1) === 61) {
			op = op0 === 60 ? '<=' : '>=';
			i += 2;
		} else {
			op = op0 === 60 ? '<' : '>';
			i += 1;
		}
	} else if (op0 === 61) {
		op = '=';
		i += 1;
	} else {
		return null;
	}
	while (i < len) {
		const c = s.charCodeAt(i);
		if (isCssSpaceCode(c)) i++;
		else if (c > 127 && /\s/.test(s[i])) i++;
		else break;
	}
	if (i >= len || !hasNoMediaLineTerm(s, i, len)) return null;
	return [s.slice(0, featEnd), op, s.slice(i).trim()];
}

const RIGHT_MEDIA_RANGE_RE = /^(.+?)\s*(<=|>=|<|>|=)\s*([a-z-]+)$/;
const DOUBLE_MEDIA_RANGE_RE =
	/^(.+?)\s*(<=|>=|<|>)\s*([a-z-]+)\s*(<=|>=|<|>)\s*(.+)$/;
const MEDIA_TYPE_PREFIX_RE =
	/^(?:all|screen|print|speech|tty|tv|braille)(?=\s|$)/;

function parseRightMediaRange(s: string): [string, string, string] | null {
	const len = s.length;
	let i = len;
	while (i > 0 && isMediaFeatureCharCode(s.charCodeAt(i - 1))) i--;
	if (i === len) return null;
	const featStart = i;
	while (i > 0) {
		const c = s.charCodeAt(i - 1);
		if (isCssSpaceCode(c)) i--;
		else if (c > 127 && /\s/.test(s[i - 1])) i--;
		else break;
	}
	if (i === 0) return null;
	let op: string;
	let opStart: number;
	const lastOp = s.charCodeAt(i - 1);
	if (lastOp === 61) {
		if (i >= 2 && (s.charCodeAt(i - 2) === 60 || s.charCodeAt(i - 2) === 62)) {
			op = s.charCodeAt(i - 2) === 60 ? '<=' : '>=';
			opStart = i - 2;
		} else {
			op = '=';
			opStart = i - 1;
		}
	} else if (lastOp === 60 || lastOp === 62) {
		op = lastOp === 60 ? '<' : '>';
		opStart = i - 1;
	} else {
		return null;
	}
	let valEnd = opStart;
	while (valEnd > 0) {
		const c = s.charCodeAt(valEnd - 1);
		if (isCssSpaceCode(c)) valEnd--;
		else if (c > 127 && /\s/.test(s[valEnd - 1])) valEnd--;
		else break;
	}
	if (valEnd === 0 || !hasNoMediaLineTerm(s, 0, valEnd)) return null;
	for (let j = 0; j < valEnd; j++) {
		const c = s.charCodeAt(j);
		if (c === 60 || c === 62 || c === 61) {
			const m = RIGHT_MEDIA_RANGE_RE.exec(s);
			return m ? [m[3], m[2], m[1].trim()] : null;
		}
	}
	return [s.slice(featStart), op, s.slice(0, valEnd).trim()];
}

function evaluateMediaFeature(
	inner: string,
	env: MediaQueryEnv,
): boolean | null {
	const rawDpr = env.dpr ?? env.devicePixelRatio;
	const dpr = rawDpr !== undefined && rawDpr > 0 ? rawDpr : 1;
	const reducedMotion = env.reducedMotion ?? 'no-preference';
	const forcedColors = env.forcedColors ?? 'none';
	const prefersContrast = env.prefersContrast ?? 'no-preference';
	const prefersReducedTransparency =
		env.prefersReducedTransparency ?? 'no-preference';
	const invertedColors = env.invertedColors ?? 'none';
	const colorGamut = env.colorGamut ?? 'srgb';
	const hover = env.hover ?? 'hover';
	const anyHover = env.anyHover ?? hover;
	const pointer = env.pointer ?? 'fine';
	const anyPointer = env.anyPointer ?? pointer;

	// Fast-skip MQ Level 4 range regexes when no range operator is present.
	if (
		inner.indexOf('<') >= 0 ||
		inner.indexOf('>') >= 0 ||
		inner.indexOf('=') >= 0
	) {
		// MQ Level 4 double-bounded range: e.g. 600px <= width <= 1200px
		const doubleRange = hasTwoMediaAngleOps(inner)
			? DOUBLE_MEDIA_RANGE_RE.exec(inner)
			: null;
		if (doubleRange) {
			const leftVal = doubleRange[1].trim();
			const op1 = doubleRange[2];
			const feat = doubleRange[3];
			const op2 = doubleRange[4];
			const rightVal = doubleRange[5].trim();
			const m1 = resolveRangeFeatureMetric(feat, leftVal, env);
			const m2 = resolveRangeFeatureMetric(feat, rightVal, env);
			if (!m1 || !m2) return null;
			return (
				compareMediaNumbers(m1.target, op1, m1.actual) &&
				compareMediaNumbers(m2.actual, op2, m2.target)
			);
		}

		// MQ Level 4 single-bounded range (feature op value): e.g. width >= 768px
		const leftRange = parseLeftMediaRange(inner);
		if (leftRange) {
			const m = resolveRangeFeatureMetric(leftRange[0], leftRange[2], env);
			if (!m) return null;
			return compareMediaNumbers(m.actual, leftRange[1], m.target);
		}

		// MQ Level 4 single-bounded range (value op feature): e.g. 768px <= width
		const rightRange = parseRightMediaRange(inner);
		if (rightRange) {
			const m = resolveRangeFeatureMetric(rightRange[0], rightRange[2], env);
			if (!m) return null;
			return compareMediaNumbers(m.target, rightRange[1], m.actual);
		}
	}

	// Classic feature: value syntax
	const colonIdx = inner.indexOf(':');
	if (colonIdx > 0) {
		const name = inner.slice(0, colonIdx).trim();
		const val = inner.slice(colonIdx + 1).trim();
		if (name === 'min-width' || name === 'min-device-width') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : env.width >= px;
		}
		if (name === 'max-width' || name === 'max-device-width') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : env.width <= px;
		}
		if (name === 'width' || name === 'device-width') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : Math.abs(env.width - px) <= 1e-6;
		}
		if (name === 'min-height' || name === 'min-device-height') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : env.height >= px;
		}
		if (name === 'max-height' || name === 'max-device-height') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : env.height <= px;
		}
		if (name === 'height' || name === 'device-height') {
			const px = parseMediaLengthPx(val);
			return px === null ? null : Math.abs(env.height - px) <= 1e-6;
		}
		if (name === 'min-aspect-ratio' || name === 'min-device-aspect-ratio') {
			if (env.height <= 0) return false;
			const ratio = parseMediaRatio(val);
			return ratio === null ? null : env.width / env.height >= ratio - 1e-6;
		}
		if (name === 'max-aspect-ratio' || name === 'max-device-aspect-ratio') {
			if (env.height <= 0) return false;
			const ratio = parseMediaRatio(val);
			return ratio === null ? null : env.width / env.height <= ratio + 1e-6;
		}
		if (name === 'aspect-ratio' || name === 'device-aspect-ratio') {
			if (env.height <= 0) return false;
			const ratio = parseMediaRatio(val);
			return ratio === null
				? null
				: Math.abs(env.width / env.height - ratio) <= 1e-4;
		}
		if (name === 'resolution') {
			const target = parseMediaResolutionDppx(val, false);
			return target === null ? null : Math.abs(dpr - target) <= 1e-4;
		}
		if (name === 'min-resolution') {
			const target = parseMediaResolutionDppx(val, false);
			return target === null ? null : dpr + 1e-6 >= target;
		}
		if (name === 'max-resolution') {
			const target = parseMediaResolutionDppx(val, false);
			return target === null ? null : dpr <= target + 1e-6;
		}
		if (name === '-webkit-min-device-pixel-ratio') {
			const target = parseMediaResolutionDppx(val, true);
			return target === null ? null : dpr + 1e-6 >= target;
		}
		if (name === '-webkit-max-device-pixel-ratio') {
			const target = parseMediaResolutionDppx(val, true);
			return target === null ? null : dpr <= target + 1e-6;
		}
		if (name === '-webkit-device-pixel-ratio') {
			const target = parseMediaResolutionDppx(val, true);
			return target === null ? null : Math.abs(dpr - target) <= 1e-4;
		}
		if (name === 'prefers-color-scheme') {
			return val === env.colorScheme;
		}
		if (name === 'orientation') {
			const actual = env.width >= env.height ? 'landscape' : 'portrait';
			return val === actual;
		}
		if (name === 'forced-colors') {
			return val === forcedColors;
		}
		if (name === 'prefers-reduced-motion') {
			return val === reducedMotion;
		}
		if (name === 'prefers-contrast') {
			return val === prefersContrast;
		}
		if (name === 'prefers-reduced-transparency') {
			return val === prefersReducedTransparency;
		}
		if (name === 'inverted-colors') {
			return val === invertedColors;
		}
		if (name === 'pointer') {
			return val === pointer;
		}
		if (name === 'any-pointer') {
			return val === anyPointer;
		}
		if (name === 'hover') {
			return val === hover;
		}
		if (name === 'any-hover') {
			return val === anyHover;
		}
		if (name === 'color-gamut') {
			if (val === 'srgb') return true;
			if (val === 'p3') return colorGamut === 'p3' || colorGamut === 'rec2020';
			if (val === 'rec2020') return colorGamut === 'rec2020';
			return false;
		}
		if (name === 'display-mode') {
			return val === 'browser';
		}
		if (name === 'scripting') {
			return val === 'enabled';
		}
		if (name === 'update') {
			return val === 'fast';
		}
		return null;
	}

	// Boolean feature context: e.g. (hover), (pointer), (color), (width)
	let isLowerIdent = inner.length > 0;
	for (let i = 0; i < inner.length; i++) {
		const c = inner.charCodeAt(i);
		if (!((c >= 97 && c <= 122) || c === 45)) {
			isLowerIdent = false;
			break;
		}
	}
	if (isLowerIdent) {
		if (inner === 'color') return true;
		if (inner === 'hover') return hover !== 'none';
		if (inner === 'any-hover') return anyHover !== 'none';
		if (inner === 'pointer') return pointer !== 'none';
		if (inner === 'any-pointer') return anyPointer !== 'none';
		if (inner === 'width' || inner === 'device-width') return env.width > 0;
		if (inner === 'height' || inner === 'device-height') return env.height > 0;
		if (inner === 'aspect-ratio' || inner === 'device-aspect-ratio') {
			return env.width > 0 && env.height > 0;
		}
		if (inner === 'resolution') return dpr > 0;
		if (inner === 'prefers-color-scheme') return true;
		if (inner === 'prefers-reduced-motion') return reducedMotion === 'reduce';
		if (inner === 'forced-colors') return forcedColors === 'active';
		if (inner === 'prefers-contrast') {
			return prefersContrast !== 'no-preference';
		}
		if (inner === 'prefers-reduced-transparency') {
			return prefersReducedTransparency === 'reduce';
		}
		if (inner === 'inverted-colors') return invertedColors === 'inverted';
		if (inner === 'color-gamut') return true;
		return null;
	}

	return null;
}

function evaluateMediaCondition(
	expr: string,
	env: MediaQueryEnv,
): boolean | null {
	const trimmed = expr.trim();
	if (!trimmed) return true;

	const orBranches = splitTopLevelByKeyword(trimmed, 'or');
	if (orBranches.length > 1) {
		let sawUnknown = false;
		for (const branch of orBranches) {
			const res = evaluateMediaCondition(branch, env);
			if (res === true) return true;
			if (res === null) sawUnknown = true;
		}
		return sawUnknown ? null : false;
	}

	const andTerms = splitTopLevelByKeyword(trimmed, 'and');
	if (andTerms.length > 1) {
		let sawUnknown = false;
		for (const term of andTerms) {
			const res = evaluateMediaCondition(term, env);
			if (res === false) return false;
			if (res === null) sawUnknown = true;
		}
		return sawUnknown ? null : true;
	}

	const notRest = stripLeadingMediaKeyword(trimmed, 'not', true);
	if (notRest !== null) {
		const res = evaluateMediaCondition(notRest, env);
		return res === null ? null : !res;
	}

	if (trimmed === 'all') return true;
	const mediaType = env.mediaType ?? 'screen';
	if (trimmed === 'screen') return mediaType === 'screen';
	if (trimmed === 'print') return mediaType === 'print';
	if (
		trimmed === 'speech' ||
		trimmed === 'tty' ||
		trimmed === 'tv' ||
		trimmed === 'braille'
	) {
		return false;
	}

	const inner = stripOuterParens(trimmed);
	if (inner !== null) {
		if (!inner) return null;
		// Check if parenthesized group contains compound condition (`not (...)`, `(...) and (...)`, `(...) or (...)`)
		if (
			inner.startsWith('(') ||
			stripLeadingMediaKeyword(inner, 'not', true) !== null ||
			splitTopLevelByKeyword(inner, 'or').length > 1 ||
			splitTopLevelByKeyword(inner, 'and').length > 1
		) {
			return evaluateMediaCondition(inner, env);
		}
		return evaluateMediaFeature(inner, env);
	}

	return null;
}

function evaluateSingleMedia(query: string, env: MediaQueryEnv): boolean {
	const trimmed = query.trim();
	if (!trimmed || trimmed === 'all') return true;

	// Strip optional `only` modifier (arbitrary CSS whitespace)
	const withoutOnly =
		stripLeadingMediaKeyword(trimmed, 'only', false) ?? trimmed;

	// In CSS Media Queries, `not <media-type> [and <condition>]` negates the
	// entire media query, whereas `not (<condition>)` negates just that condition.
	const notRest = stripLeadingMediaKeyword(withoutOnly, 'not', false);
	if (notRest !== null) {
		if (MEDIA_TYPE_PREFIX_RE.test(notRest)) {
			return evaluateMediaCondition(notRest, env) === false;
		}
	}

	return evaluateMediaCondition(withoutOnly, env) === true;
}

const MEDIA_QUERY_CACHE_MAX = 256;
const MEDIA_QUERY_CACHE_EVICT_BATCH = Math.max(1, MEDIA_QUERY_CACHE_MAX >> 3);
interface EnvMediaCache {
	width: number;
	height: number;
	colorScheme: MediaQueryEnv['colorScheme'];
	mediaType: MediaQueryEnv['mediaType'];
	dpr: MediaQueryEnv['dpr'];
	devicePixelRatio: MediaQueryEnv['devicePixelRatio'];
	reducedMotion: MediaQueryEnv['reducedMotion'];
	forcedColors: MediaQueryEnv['forcedColors'];
	prefersContrast: MediaQueryEnv['prefersContrast'];
	prefersReducedTransparency: MediaQueryEnv['prefersReducedTransparency'];
	invertedColors: MediaQueryEnv['invertedColors'];
	colorGamut: MediaQueryEnv['colorGamut'];
	hover: MediaQueryEnv['hover'];
	anyHover: MediaQueryEnv['anyHover'];
	pointer: MediaQueryEnv['pointer'];
	anyPointer: MediaQueryEnv['anyPointer'];
	entries: Map<string, boolean>;
}
const mediaQueryEnvCache = new WeakMap<MediaQueryEnv, EnvMediaCache>();

function getEnvMediaCache(env: MediaQueryEnv): Map<string, boolean> {
	let cached = mediaQueryEnvCache.get(env);
	if (cached) {
		if (
			cached.width === env.width &&
			cached.height === env.height &&
			cached.colorScheme === env.colorScheme &&
			cached.mediaType === env.mediaType &&
			cached.dpr === env.dpr &&
			cached.devicePixelRatio === env.devicePixelRatio &&
			cached.reducedMotion === env.reducedMotion &&
			cached.forcedColors === env.forcedColors &&
			cached.prefersContrast === env.prefersContrast &&
			cached.prefersReducedTransparency === env.prefersReducedTransparency &&
			cached.invertedColors === env.invertedColors &&
			cached.colorGamut === env.colorGamut &&
			cached.hover === env.hover &&
			cached.anyHover === env.anyHover &&
			cached.pointer === env.pointer &&
			cached.anyPointer === env.anyPointer
		) {
			return cached.entries;
		}
		cached.width = env.width;
		cached.height = env.height;
		cached.colorScheme = env.colorScheme;
		cached.mediaType = env.mediaType;
		cached.dpr = env.dpr;
		cached.devicePixelRatio = env.devicePixelRatio;
		cached.reducedMotion = env.reducedMotion;
		cached.forcedColors = env.forcedColors;
		cached.prefersContrast = env.prefersContrast;
		cached.prefersReducedTransparency = env.prefersReducedTransparency;
		cached.invertedColors = env.invertedColors;
		cached.colorGamut = env.colorGamut;
		cached.hover = env.hover;
		cached.anyHover = env.anyHover;
		cached.pointer = env.pointer;
		cached.anyPointer = env.anyPointer;
		cached.entries.clear();
		return cached.entries;
	}
	cached = {
		width: env.width,
		height: env.height,
		colorScheme: env.colorScheme,
		mediaType: env.mediaType,
		dpr: env.dpr,
		devicePixelRatio: env.devicePixelRatio,
		reducedMotion: env.reducedMotion,
		forcedColors: env.forcedColors,
		prefersContrast: env.prefersContrast,
		prefersReducedTransparency: env.prefersReducedTransparency,
		invertedColors: env.invertedColors,
		colorGamut: env.colorGamut,
		hover: env.hover,
		anyHover: env.anyHover,
		pointer: env.pointer,
		anyPointer: env.anyPointer,
		entries: new Map<string, boolean>(),
	};
	mediaQueryEnvCache.set(env, cached);
	return cached.entries;
}

export function evaluateMediaQuery(query: string, env: MediaQueryEnv): boolean {
	const raw = String(query ?? '');
	if (!raw || raw === 'all') return true;
	const cacheable =
		raw.length <= 512 && typeof env === 'object' && env !== null;
	const envCache = cacheable ? getEnvMediaCache(env) : null;
	if (envCache) {
		const hit = envCache.get(raw);
		if (hit !== undefined) return hit;
	}
	const normalized = stripComments(raw).trim().toLowerCase();
	if (!normalized || normalized === 'all') {
		if (envCache) {
			if (envCache.size >= MEDIA_QUERY_CACHE_MAX) {
				let removed = 0;
				for (const oldest of envCache.keys()) {
					envCache.delete(oldest);
					if (++removed >= MEDIA_QUERY_CACHE_EVICT_BATCH) break;
				}
			}
			envCache.set(raw, true);
		}
		return true;
	}
	const list = splitTopLevelByComma(normalized);
	let result = false;
	for (const part of list) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		if (evaluateSingleMedia(trimmed, env)) {
			result = true;
			break;
		}
	}
	if (envCache) {
		if (envCache.size >= MEDIA_QUERY_CACHE_MAX) {
			let removed = 0;
			for (const oldest of envCache.keys()) {
				envCache.delete(oldest);
				if (++removed >= MEDIA_QUERY_CACHE_EVICT_BATCH) break;
			}
		}
		envCache.set(raw, result);
	}
	return result;
}

function compareSpecificity(a: Specificity, b: Specificity): number {
	if (a[0] !== b[0]) return a[0] - b[0];
	if (a[1] !== b[1]) return a[1] - b[1];
	return a[2] - b[2];
}

function hasVarFunction(value: string): boolean {
	if (value.length < 4) return false;
	let idx = value.indexOf('(', 3);
	while (idx !== -1) {
		if (
			(value.charCodeAt(idx - 3) | 32) === 118 &&
			(value.charCodeAt(idx - 2) | 32) === 97 &&
			(value.charCodeAt(idx - 1) | 32) === 114
		)
			return true;
		idx = value.indexOf('(', idx + 1);
	}
	return false;
}

const MAX_VAR_EXPAND_LEN = 16384;

function resolveVarFunctions(
	value: string,
	props: { get(key: string): string | undefined },
	depth = 0,
	visited?: Set<string>,
): string {
	return resolveVarFunctionsInner(value, props, depth, visited) ?? '';
}

function resolveVarFunctionsInner(
	value: string,
	props: { get(key: string): string | undefined },
	depth: number,
	visited?: Set<string>,
): string | null {
	if (depth > 8 || !hasVarFunction(value)) return value;
	let out = '';
	let changed = false;
	let outLen = 0;
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = 0;
	while (i < len) {
		const c = value.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < len) {
				i += 2;
				continue;
			}
			if (c === quote) quote = 0;
			i++;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			i++;
			continue;
		}
		if (
			(c | 32) === 118 &&
			i + 3 < len &&
			(value.charCodeAt(i + 1) | 32) === 97 &&
			(value.charCodeAt(i + 2) | 32) === 114 &&
			value.charCodeAt(i + 3) === 40 &&
			(i === 0 || !isIdentCharCode(value.charCodeAt(i - 1)))
		) {
			let j = i + 4;
			let parenDepth = 1;
			let innerQuote = 0;
			let commaIdx = -1;
			while (j < len && parenDepth > 0) {
				const ic = value.charCodeAt(j);
				if (innerQuote !== 0) {
					if (ic === 92 && j + 1 < len) {
						j += 2;
						continue;
					}
					if (ic === innerQuote) innerQuote = 0;
				} else if (ic === 34 || ic === 39) {
					innerQuote = ic;
				} else if (ic === 40) {
					parenDepth++;
				} else if (ic === 41) {
					parenDepth--;
					if (parenDepth === 0) break;
				} else if (ic === 44 && parenDepth === 1 && commaIdx < 0) {
					commaIdx = j;
				}
				j++;
			}
			if (parenDepth === 0) {
				const varName = (
					commaIdx >= 0 ? value.slice(i + 4, commaIdx) : value.slice(i + 4, j)
				).trim();
				if (varName.startsWith('--') && varName.length > 2) {
					const fallback =
						commaIdx >= 0 ? value.slice(commaIdx + 1, j).trim() : undefined;
					const inCycle = visited !== undefined && visited.has(varName);
					if (inCycle && fallback === undefined) return null;
					const resolved = inCycle ? undefined : props.get(varName);
					let replacement = '';
					if (resolved !== undefined) {
						const nextVisited = visited ?? new Set<string>();
						nextVisited.add(varName);
						const sub = resolveVarFunctionsInner(
							resolved,
							props,
							depth + 1,
							nextVisited,
						);
						nextVisited.delete(varName);
						if (sub !== null) {
							replacement = sub;
						} else if (fallback !== undefined) {
							const fb = resolveVarFunctionsInner(
								fallback,
								props,
								depth + 1,
								visited,
							);
							if (fb === null) return null;
							replacement = fb;
						} else {
							return null;
						}
					} else if (fallback !== undefined) {
						const fb = resolveVarFunctionsInner(
							fallback,
							props,
							depth + 1,
							visited,
						);
						if (fb === null) return null;
						replacement = fb;
					}
					const prefix = value.slice(lastCopy, i);
					outLen += prefix.length + replacement.length;
					if (outLen > MAX_VAR_EXPAND_LEN) {
						const remain = Math.max(
							0,
							MAX_VAR_EXPAND_LEN - (outLen - replacement.length),
						);
						out += prefix + replacement.slice(0, remain);
						return out;
					}
					out += prefix + replacement;
					changed = true;
					lastCopy = j + 1;
					i = j + 1;
					continue;
				}
			}
		}
		i++;
	}
	if (!changed) return value;
	if (lastCopy < len) {
		const tail = value.slice(lastCopy);
		if (outLen + tail.length > MAX_VAR_EXPAND_LEN) {
			out += tail.slice(0, Math.max(0, MAX_VAR_EXPAND_LEN - outLen));
		} else {
			out += tail;
		}
	}
	return out;
}

function extractScopeRootSelector(prelude: string): string | null {
	const trimmed = prelude.trim();
	if (!trimmed.startsWith('(')) return null;
	let depth = 0;
	let quote = 0;
	for (let i = 0; i < trimmed.length; i++) {
		const c = trimmed.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < trimmed.length) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 40) depth++;
		else if (c === 41) {
			depth--;
			if (depth === 0) {
				const inner = trimmed.slice(1, i).trim();
				return inner || null;
			}
		}
	}
	return null;
}

function replaceAmpersand(
	selector: string,
	replacement: string,
): { text: string; replaced: boolean } {
	if (selector.indexOf('&') === -1) {
		return { text: selector, replaced: false };
	}
	let out = '';
	let last = 0;
	let quote = 0;
	let replaced = false;
	for (let i = 0; i < selector.length; i++) {
		const c = selector.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < selector.length) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 38) {
			if (i > last) out += selector.slice(last, i);
			out += replacement;
			last = i + 1;
			replaced = true;
		}
	}
	if (!replaced) return { text: selector, replaced: false };
	if (last < selector.length) out += selector.slice(last);
	return { text: out, replaced: true };
}

function resolveNestedSelector(
	parentSelector: string,
	childSelector: string,
	isScope = false,
): string {
	let wrappedParent: string;
	if (parentSelector.indexOf(',') === -1) {
		const trimmedParent = parentSelector.trim();
		if (!trimmedParent) return childSelector;
		wrappedParent = trimmedParent;
	} else {
		const rawParents = splitTopLevelByComma(parentSelector);
		const parentList: string[] = [];
		for (let i = 0; i < rawParents.length; i++) {
			const t = rawParents[i].trim();
			if (t) parentList.push(t);
		}
		if (parentList.length === 0) return childSelector;
		if (parentList.length === 1) {
			wrappedParent = parentList[0];
		} else {
			let joinedParents = parentList[0];
			for (let i = 1; i < parentList.length; i++) {
				joinedParents += `, ${parentList[i]}`;
			}
			wrappedParent = `:is(${joinedParents})`;
		}
	}
	if (childSelector.indexOf(',') === -1) {
		const rawChild = childSelector.trim();
		if (!rawChild) return '';
		if (isScope) {
			const child = replaceScopePseudo(rawChild, wrappedParent);
			if (child !== rawChild) return child;
		}
		const amp = replaceAmpersand(rawChild, wrappedParent);
		return amp.replaced ? amp.text : `${wrappedParent} ${rawChild}`;
	}
	const rawChildren = splitTopLevelByComma(childSelector);
	let out = '';
	for (let i = 0; i < rawChildren.length; i++) {
		const rawChild = rawChildren[i].trim();
		if (!rawChild) continue;
		if (isScope) {
			const child = replaceScopePseudo(rawChild, wrappedParent);
			if (child !== rawChild) {
				out = out ? `${out}, ${child}` : child;
				continue;
			}
		}
		const amp = replaceAmpersand(rawChild, wrappedParent);
		const resolved = amp.replaced ? amp.text : `${wrappedParent} ${rawChild}`;
		out = out ? `${out}, ${resolved}` : resolved;
	}
	return out;
}

function compareMatchedRules(a: MatchedRule, b: MatchedRule): number {
	const la = a.layerOrder ?? Number.POSITIVE_INFINITY;
	const lb = b.layerOrder ?? Number.POSITIVE_INFINITY;
	if (la !== lb) return la - lb;
	const cmp = compareSpecificity(a.specificity, b.specificity);
	if (cmp !== 0) return cmp;
	return a.sheetId !== b.sheetId ? a.sheetId - b.sheetId : a.order - b.order;
}

interface CompiledRule {
	sheetId: number;
	order: number;
	media: string | null;
	layerOrder: number;
	selectorText: string;
	parsedSelectors: ComplexSelector[];
	declarations: CSSDeclaration[] | null;
	declSource?: string;
	declStart?: number;
	declEnd?: number;
	hasRelational: boolean;
}

function getCompiledRuleDeclarations(rule: CompiledRule): CSSDeclaration[] {
	if (rule.declarations !== null) return rule.declarations;
	const decls =
		rule.declSource !== undefined &&
		rule.declStart !== undefined &&
		rule.declEnd !== undefined
			? parseDeclarationsRange(rule.declSource, rule.declStart, rule.declEnd)
			: [];
	rule.declarations = decls;
	rule.declSource = undefined;
	rule.declStart = undefined;
	rule.declEnd = undefined;
	return decls;
}

export interface ComputedStyleResult {
	getPropertyValue(property: string): string;
	toObject(): Record<string, string>;
}

interface HasRuleIndex {
	byId: Map<string, CompiledRule[]>;
	byClass: Map<string, CompiledRule[]>;
	byTag: Map<string, CompiledRule[]>;
	universal: CompiledRule[];
}

interface SheetRuleIndex {
	byId: Map<string, CompiledRule[]>;
	byClass: Map<string, CompiledRule[]>;
	byTag: Map<string, CompiledRule[]>;
	universal: CompiledRule[];
	hasRules: CompiledRule[];
	hasIndex: HasRuleIndex | null;
}

interface CachedStyleNode {
	sheetGen: number;
	selfVer: number;
	parentChildVer: number;
	ancestorsVer: number;
	chainVer: number;
	own: Map<string, string>;
	parent: CachedStyleNode | null;
	baseParent: CachedStyleNode | null;
	baseMatched?: MatchedRule[];
	baseHasImportant?: boolean;
	inlineNormal?: CSSDeclaration[] | null;
	inlineImportant?: CSSDeclaration[] | null;
}

function parseInlineStyleDecls(element: VirtualElement): {
	inlineNormal: CSSDeclaration[] | null;
	inlineImportant: CSSDeclaration[] | null;
} {
	const rawInline = element.getAttribute('style');
	if (!rawInline) return { inlineNormal: null, inlineImportant: null };
	const inlineDecls = parseDeclarations(rawInline);
	let inlineNormal: CSSDeclaration[] | null = null;
	let inlineImportant: CSSDeclaration[] | null = null;
	for (let i = 0; i < inlineDecls.length; i++) {
		const decl = inlineDecls[i];
		if (decl.important) {
			if (!inlineImportant) inlineImportant = [];
			inlineImportant.push(decl);
		} else {
			if (!inlineNormal) inlineNormal = [];
			inlineNormal.push(decl);
		}
	}
	return { inlineNormal, inlineImportant };
}

function isBorderStyleKeyword(lower: string): boolean {
	switch (lower) {
		case 'none':
		case 'hidden':
		case 'dotted':
		case 'dashed':
		case 'solid':
		case 'double':
		case 'groove':
		case 'ridge':
		case 'inset':
		case 'outset':
			return true;
		default:
			return false;
	}
}

function splitCssValueTokens(value: string): string[] {
	const tokens: string[] = [];
	const len = value.length;
	let i = 0;
	while (i < len) {
		while (i < len) {
			const c = value.charCodeAt(i);
			if (c !== 32 && (c < 9 || c > 13)) break;
			i++;
		}
		if (i >= len) break;
		const start = i;
		let depth = 0;
		while (i < len) {
			const c = value.charCodeAt(i);
			if (c === 40) depth++;
			else if (c === 41 && depth > 0) depth--;
			else if (depth === 0 && (c === 32 || (c >= 9 && c <= 13))) break;
			i++;
		}
		tokens.push(value.slice(start, i));
	}
	return tokens;
}

function setExpandedOwn(
	own: Map<string, string>,
	property: string,
	value: string,
): void {
	own.set(property, value);
	if (property === 'margin' || property === 'padding') {
		const parts = splitCssValueTokens(value);
		const n = parts.length;
		if (n === 0 || n > 4) return;
		const top = parts[0];
		const right = n >= 2 ? parts[1] : parts[0];
		const bottom = n >= 3 ? parts[2] : parts[0];
		const left = n === 4 ? parts[3] : right;
		own.set(`${property}-top`, top);
		own.set(`${property}-right`, right);
		own.set(`${property}-bottom`, bottom);
		own.set(`${property}-left`, left);
		return;
	}
	if (property === 'border') {
		const parts = splitCssValueTokens(value);
		if (parts.length === 0) return;
		if (parts.length === 1) {
			const p0 = parts[0];
			if (p0.length === 7 || p0.length === 5) {
				const kw =
					p0 === 'inherit' || p0 === 'initial' || p0 === 'unset'
						? p0
						: p0.toLowerCase();
				if (kw === 'inherit' || kw === 'initial' || kw === 'unset') {
					own.set('border-top-width', kw);
					own.set('border-right-width', kw);
					own.set('border-bottom-width', kw);
					own.set('border-left-width', kw);
					own.set('border-top-style', kw);
					own.set('border-right-style', kw);
					own.set('border-bottom-style', kw);
					own.set('border-left-style', kw);
					own.set('border-top-color', kw);
					own.set('border-right-color', kw);
					own.set('border-bottom-color', kw);
					own.set('border-left-color', kw);
					return;
				}
			}
		}
		let width: string | null = null;
		let style: string | null = null;
		let color: string | null = null;
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			const c0 = part.charCodeAt(0);
			if (width === null && ((c0 >= 48 && c0 <= 57) || c0 === 46)) {
				width = part;
			} else if (style === null && (part === 'solid' || part === 'none')) {
				style = part;
			} else {
				const lower = part.toLowerCase();
				if (style === null && isBorderStyleKeyword(lower)) {
					style = part;
				} else if (
					width === null &&
					(lower === 'thin' || lower === 'medium' || lower === 'thick')
				) {
					width = part;
				} else if (color === null) {
					color = part;
				}
			}
		}
		if (width === null && (style === 'none' || style === 'hidden')) {
			width = '0px';
		}
		if (width !== null) {
			own.set('border-top-width', width);
			own.set('border-right-width', width);
			own.set('border-bottom-width', width);
			own.set('border-left-width', width);
		}
		if (style !== null) {
			own.set('border-top-style', style);
			own.set('border-right-style', style);
			own.set('border-bottom-style', style);
			own.set('border-left-style', style);
		}
		if (color !== null) {
			own.set('border-top-color', color);
			own.set('border-right-color', color);
			own.set('border-bottom-color', color);
			own.set('border-left-color', color);
		}
	}
}

function applyCascadeRulesToMap(
	localName: string,
	matched: MatchedRule[],
	inlineNormal: CSSDeclaration[] | null,
	inlineImportant: CSSDeclaration[] | null,
): { own: Map<string, string>; hasImportant: boolean } {
	const own = new Map<string, string>();
	// UA default display.
	own.set('display', getDefaultDisplay(localName));

	let importantRules: Array<{
		decl: CSSDeclaration;
		layerOrder: number;
	}> | null = null;

	for (let i = 0; i < matched.length; i++) {
		const rule = matched[i];
		const ruleLayer = rule.layerOrder ?? Number.POSITIVE_INFINITY;
		const decls = rule.declarations;
		for (let j = 0; j < decls.length; j++) {
			const decl = decls[j];
			if (decl.important) {
				if (!importantRules) importantRules = [];
				importantRules.push({ decl, layerOrder: ruleLayer });
			} else {
				setExpandedOwn(own, decl.property, decl.value);
			}
		}
	}

	// Inline style normal declarations.
	if (inlineNormal) {
		for (let i = 0; i < inlineNormal.length; i++) {
			const decl = inlineNormal[i];
			setExpandedOwn(own, decl.property, decl.value);
		}
	}

	// !important author rules (CSS Cascade 5: earlier layers beat later layers,
	// and layered !important beats unlayered !important).
	if (importantRules) {
		if (importantRules.length > 1) {
			let sorted = true;
			for (let i = 1; i < importantRules.length; i++) {
				if (importantRules[i].layerOrder > importantRules[i - 1].layerOrder) {
					sorted = false;
					break;
				}
			}
			if (!sorted) {
				importantRules.sort((a, b) => {
					if (a.layerOrder !== b.layerOrder) return b.layerOrder - a.layerOrder;
					return 0;
				});
			}
		}
		for (let i = 0; i < importantRules.length; i++) {
			const entry = importantRules[i];
			setExpandedOwn(own, entry.decl.property, entry.decl.value);
		}
	}

	// !important inline declarations (highest priority).
	if (inlineImportant) {
		for (let i = 0; i < inlineImportant.length; i++) {
			const decl = inlineImportant[i];
			setExpandedOwn(own, decl.property, decl.value);
		}
	}

	return { own, hasImportant: importantRules !== null };
}

function overlayHasMatchedOwn(
	localName: string,
	base: CachedStyleNode,
	hasMatched: MatchedRule[],
): Map<string, string> {
	const baseMatched = base.baseMatched ?? [];
	const inlineNormal = base.inlineNormal ?? null;
	const inlineImportant = base.inlineImportant ?? null;

	// Fast path: when there are no inline styles, no !important rules in base or
	// hasMatched, and every hasMatched rule sorts after every baseMatched rule,
	// clone base.own and overlay hasMatched directly in O(|hasDecls|).
	let canDirectOverlay =
		!base.baseHasImportant &&
		!inlineNormal &&
		!inlineImportant &&
		(baseMatched.length === 0 ||
			compareMatchedRules(baseMatched[baseMatched.length - 1], hasMatched[0]) <=
				0);
	if (canDirectOverlay) {
		for (let i = 0; i < hasMatched.length; i++) {
			const decls = hasMatched[i].declarations;
			for (let j = 0; j < decls.length; j++) {
				if (decls[j].important) {
					canDirectOverlay = false;
					break;
				}
			}
			if (!canDirectOverlay) break;
		}
	}
	if (canDirectOverlay) {
		const own = new Map(base.own);
		for (let i = 0; i < hasMatched.length; i++) {
			const decls = hasMatched[i].declarations;
			for (let j = 0; j < decls.length; j++) {
				setExpandedOwn(own, decls[j].property, decls[j].value);
			}
		}
		return own;
	}

	// Exact CSS Cascade 5 fallback: two-pointer merge of already-sorted
	// baseMatched and hasMatched (zero selector matching or inline re-parsing).
	const merged: MatchedRule[] = new Array(
		baseMatched.length + hasMatched.length,
	);
	let bi = 0;
	let hi = 0;
	let out = 0;
	while (bi < baseMatched.length && hi < hasMatched.length) {
		if (compareMatchedRules(baseMatched[bi], hasMatched[hi]) <= 0) {
			merged[out++] = baseMatched[bi++];
		} else {
			merged[out++] = hasMatched[hi++];
		}
	}
	while (bi < baseMatched.length) merged[out++] = baseMatched[bi++];
	while (hi < hasMatched.length) merged[out++] = hasMatched[hi++];

	return applyCascadeRulesToMap(
		localName,
		merged,
		inlineNormal,
		inlineImportant,
	).own;
}

function indexCompiledRules(rules: CompiledRule[]): SheetRuleIndex {
	const byId = new Map<string, CompiledRule[]>();
	const byClass = new Map<string, CompiledRule[]>();
	const byTag = new Map<string, CompiledRule[]>();
	const universal: CompiledRule[] = [];
	const hasRules: CompiledRule[] = [];

	// Pass 1: count class frequencies across subject compounds so multi-class
	// selectors (like Polymer's `.style-scope.ytd-video-renderer`) are bucketed
	// under their rarest class instead of colliding thousands of rules in one
	// `.style-scope` bucket.
	const classFreq = new Map<string, number>();
	for (let r = 0; r < rules.length; r++) {
		const rule = rules[r];
		if (rule.hasRelational) continue;
		for (let s = 0; s < rule.parsedSelectors.length; s++) {
			const subject = rule.parsedSelectors[s].compounds[0];
			if (!subject || subject.ids.length > 0 || subject.classes.length === 0) {
				continue;
			}
			for (let c = 0; c < subject.classes.length; c++) {
				const cls = subject.classes[c];
				classFreq.set(cls, (classFreq.get(cls) ?? 0) + 1);
			}
		}
	}

	const pushBucket = (
		map: Map<string, CompiledRule[]>,
		key: string,
		rule: CompiledRule,
	): void => {
		let bucket = map.get(key);
		if (!bucket) {
			bucket = [];
			map.set(key, bucket);
		}
		if (bucket[bucket.length - 1] !== rule) {
			bucket.push(rule);
		}
	};

	for (let r = 0; r < rules.length; r++) {
		const rule = rules[r];
		if (rule.hasRelational) {
			hasRules.push(rule);
			continue;
		}
		let addedUniversal = false;
		for (let s = 0; s < rule.parsedSelectors.length; s++) {
			const subject = rule.parsedSelectors[s].compounds[0];
			if (!subject) {
				if (!addedUniversal) {
					universal.push(rule);
					addedUniversal = true;
				}
				continue;
			}
			if (subject.ids.length > 0) {
				pushBucket(byId, subject.ids[0], rule);
			} else if (subject.classes.length > 0) {
				let bestClass = subject.classes[0];
				let bestCount = classFreq.get(bestClass) ?? 0;
				for (let c = 1; c < subject.classes.length; c++) {
					const cls = subject.classes[c];
					const cnt = classFreq.get(cls) ?? 0;
					if (cnt < bestCount) {
						bestClass = cls;
						bestCount = cnt;
					}
				}
				pushBucket(byClass, bestClass, rule);
			} else if (subject.tag) {
				pushBucket(byTag, subject.tag, rule);
			} else if (!addedUniversal) {
				universal.push(rule);
				addedUniversal = true;
			}
		}
	}

	let hasIndex: HasRuleIndex | null = null;
	if (hasRules.length > 0) {
		const hasById = new Map<string, CompiledRule[]>();
		const hasByClass = new Map<string, CompiledRule[]>();
		const hasByTag = new Map<string, CompiledRule[]>();
		const hasUniversal: CompiledRule[] = [];
		for (let r = 0; r < hasRules.length; r++) {
			const rule = hasRules[r];
			let addedUniversal = false;
			for (let s = 0; s < rule.parsedSelectors.length; s++) {
				const subject = rule.parsedSelectors[s].compounds[0];
				if (!subject) {
					if (!addedUniversal) {
						hasUniversal.push(rule);
						addedUniversal = true;
					}
					continue;
				}
				if (subject.ids.length > 0) {
					pushBucket(hasById, subject.ids[0], rule);
				} else if (subject.classes.length > 0) {
					pushBucket(hasByClass, subject.classes[0], rule);
				} else if (subject.tag) {
					pushBucket(hasByTag, subject.tag, rule);
				} else if (!addedUniversal) {
					hasUniversal.push(rule);
					addedUniversal = true;
				}
			}
		}
		hasIndex = {
			byId: hasById,
			byClass: hasByClass,
			byTag: hasByTag,
			universal: hasUniversal,
		};
	}

	return { byId, byClass, byTag, universal, hasRules, hasIndex };
}

interface SheetEntry {
	sheetId: number;
	rawCss: string;
	options: {
		baseUrl?: string;
		resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
		namespaceCustomProps?: boolean;
		scopeViewportUnits?: boolean;
	};
	scoped: ScopedCSSResult | null;
	rules: CompiledRule[] | null;
	index: SheetRuleIndex | null;
}

const COMPUTED_LENGTH_PROPERTIES = new Set([
	'width',
	'height',
	'min-width',
	'min-height',
	'max-width',
	'max-height',
	'top',
	'right',
	'bottom',
	'left',
	'margin-top',
	'margin-right',
	'margin-bottom',
	'margin-left',
	'padding-top',
	'padding-right',
	'padding-bottom',
	'padding-left',
	'border-top-width',
	'border-right-width',
	'border-bottom-width',
	'border-left-width',
	'letter-spacing',
	'word-spacing',
	'text-indent',
	'gap',
	'row-gap',
	'column-gap',
	'flex-basis',
	'outline-width',
	'border-radius',
]);

interface ComputedLengthContext {
	rootPx: number;
	emPx: number;
	pctBasePx: number | null;
	vwPx: number | null;
	vhPx: number | null;
}

function formatComputedPx(px: number): string {
	const rounded = Math.round(px * 10000) / 10000;
	return `${Object.is(rounded, -0) ? 0 : rounded}px`;
}

function extractLineHeightFromFontShorthand(shorthand: string): string | null {
	const s = shorthand.trim();
	if (!s || s.indexOf('/') < 0) return null;
	let quote = 0;
	let parens = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92 && i + 1 < s.length) {
				i++;
				continue;
			}
			if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) {
			quote = c;
			continue;
		}
		if (c === 40) {
			parens++;
			continue;
		}
		if (c === 41) {
			if (parens > 0) parens--;
			continue;
		}
		if (c === 47 && parens === 0) {
			let start = i + 1;
			while (start < s.length && isCssSpaceCode(s.charCodeAt(start))) start++;
			let end = start;
			let innerParens = 0;
			while (end < s.length) {
				const ch = s.charCodeAt(end);
				if (ch === 40) innerParens++;
				else if (ch === 41 && innerParens > 0) innerParens--;
				else if (innerParens === 0 && isCssSpaceCode(ch)) break;
				end++;
			}
			if (end > start) return s.slice(start, end);
			return null;
		}
	}
	return null;
}

function resolveComputedUnitFactor(
	unit: string,
	ctx: ComputedLengthContext,
): number | null {
	switch (unit) {
		case '':
		case 'px':
			return 1;
		case 'rem':
			return ctx.rootPx;
		case 'em':
			return ctx.emPx;
		case '%':
			return ctx.pctBasePx !== null ? ctx.pctBasePx / 100 : null;
		case 'pt':
			return 96 / 72;
		case 'pc':
			return 16;
		case 'in':
			return 96;
		case 'cm':
			return 96 / 2.54;
		case 'mm':
			return 96 / 25.4;
		case 'q':
			return 96 / 101.6;
		case 'vw':
		case 'dvw':
		case 'svw':
		case 'lvw':
		case 'vi':
			return ctx.vwPx !== null ? ctx.vwPx / 100 : null;
		case 'vh':
		case 'dvh':
		case 'svh':
		case 'lvh':
		case 'vb':
			return ctx.vhPx !== null ? ctx.vhPx / 100 : null;
		case 'vmin':
		case 'dvmin':
		case 'svmin':
		case 'lvmin':
			return ctx.vwPx !== null && ctx.vhPx !== null
				? Math.min(ctx.vwPx, ctx.vhPx) / 100
				: null;
		case 'vmax':
		case 'dvmax':
		case 'svmax':
		case 'lvmax':
			return ctx.vwPx !== null && ctx.vhPx !== null
				? Math.max(ctx.vwPx, ctx.vhPx) / 100
				: null;
		default:
			return null;
	}
}

function parseComputedCalcPx(
	input: string,
	ctx: ComputedLengthContext,
): number | null {
	let pos = 0;
	const len = input.length;

	const skipWs = () => {
		while (pos < len && isCssSpaceCode(input.charCodeAt(pos))) pos++;
	};

	const parseAddSub = (): number | null => {
		let left = parseMulDiv();
		if (left === null) return null;
		while (true) {
			skipWs();
			if (pos >= len) break;
			const op = input.charCodeAt(pos);
			if (op === 43 || op === 45) {
				pos++;
				const right = parseMulDiv();
				if (right === null) return null;
				left = op === 43 ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseMulDiv = (): number | null => {
		let left = parseUnary();
		if (left === null) return null;
		while (true) {
			skipWs();
			if (pos >= len) break;
			const op = input.charCodeAt(pos);
			if (op === 42 || op === 47) {
				pos++;
				const right = parseUnary();
				if (right === null) return null;
				if (op === 47) {
					if (right === 0 || !Number.isFinite(right)) return null;
					left /= right;
				} else {
					left *= right;
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parseUnary = (): number | null => {
		skipWs();
		if (pos < len) {
			const c = input.charCodeAt(pos);
			if (c === 43) {
				pos++;
				return parseUnary();
			}
			if (c === 45) {
				pos++;
				const v = parseUnary();
				return v === null ? null : -v;
			}
		}
		return parsePrimary();
	};

	const parsePrimary = (): number | null => {
		skipWs();
		if (pos >= len) return null;
		if (input.charCodeAt(pos) === 40) {
			pos++;
			const val = parseAddSub();
			if (val === null) return null;
			skipWs();
			if (pos < len && input.charCodeAt(pos) === 41) {
				pos++;
				return val;
			}
			return null;
		}
		const fnStart = pos;
		while (pos < len && isAsciiAlphaCode(input.charCodeAt(pos))) pos++;
		if (pos > fnStart) {
			const fnLen = pos - fnStart;
			let fnName: string;
			if (
				fnLen === 4 &&
				(input.charCodeAt(fnStart) | 32) === 99 &&
				(input.charCodeAt(fnStart + 1) | 32) === 97 &&
				(input.charCodeAt(fnStart + 2) | 32) === 108 &&
				(input.charCodeAt(fnStart + 3) | 32) === 99
			) {
				fnName = 'calc';
			} else if (
				fnLen === 3 &&
				(input.charCodeAt(fnStart) | 32) === 109 &&
				(input.charCodeAt(fnStart + 1) | 32) === 105 &&
				(input.charCodeAt(fnStart + 2) | 32) === 110
			) {
				fnName = 'min';
			} else if (
				fnLen === 3 &&
				(input.charCodeAt(fnStart) | 32) === 109 &&
				(input.charCodeAt(fnStart + 1) | 32) === 97 &&
				(input.charCodeAt(fnStart + 2) | 32) === 120
			) {
				fnName = 'max';
			} else if (
				fnLen === 5 &&
				(input.charCodeAt(fnStart) | 32) === 99 &&
				(input.charCodeAt(fnStart + 1) | 32) === 108 &&
				(input.charCodeAt(fnStart + 2) | 32) === 97 &&
				(input.charCodeAt(fnStart + 3) | 32) === 109 &&
				(input.charCodeAt(fnStart + 4) | 32) === 112
			) {
				fnName = 'clamp';
			} else {
				fnName = input.slice(fnStart, pos).toLowerCase();
			}
			if (pos < len && input.charCodeAt(pos) === 40) {
				pos++;
				const args: number[] = [];
				while (true) {
					const a = parseAddSub();
					if (a === null) return null;
					args.push(a);
					skipWs();
					if (pos >= len) return null;
					const ch = input.charCodeAt(pos);
					if (ch === 44) {
						pos++;
						continue;
					}
					if (ch === 41) {
						pos++;
						break;
					}
					return null;
				}
				let val: number;
				if (fnName === 'calc' && args.length === 1) val = args[0];
				else if (fnName === 'min' && args.length > 0) {
					val = args[0];
					for (let i = 1; i < args.length; i++) val = Math.min(val, args[i]);
				} else if (fnName === 'max' && args.length > 0) {
					val = args[0];
					for (let i = 1; i < args.length; i++) val = Math.max(val, args[i]);
				} else if (fnName === 'clamp' && args.length === 3) {
					val = Math.max(args[0], Math.min(args[1], args[2]));
				} else return null;
				return Number.isFinite(val) ? val : null;
			}
			return null;
		}

		const numStart = pos;
		let intVal = 0;
		let fracVal = 0;
		let fracScale = 1;
		let digits = 0;
		while (pos < len) {
			const dc = input.charCodeAt(pos);
			if (dc < 48 || dc > 57) break;
			if (digits < 15) intVal = intVal * 10 + (dc - 48);
			digits++;
			pos++;
		}
		const hasInt = pos > numStart;
		let hasFrac = false;
		if (pos < len && input.charCodeAt(pos) === 46) {
			const fstart = pos + 1;
			let k = fstart;
			while (k < len) {
				const dc = input.charCodeAt(k);
				if (dc < 48 || dc > 57) break;
				if (digits < 15) {
					fracVal = fracVal * 10 + (dc - 48);
					fracScale *= 10;
				}
				digits++;
				k++;
			}
			if (k > fstart) {
				hasFrac = true;
				pos = k;
			}
		}
		if (!hasInt && !hasFrac) return null;
		const num =
			digits <= 15
				? hasFrac
					? intVal + fracVal / fracScale
					: intVal
				: Number.parseFloat(input.slice(numStart, pos));
		if (!Number.isFinite(num)) return null;
		let unit: string;
		if (pos < len && input.charCodeAt(pos) === 37) {
			unit = '%';
			pos++;
		} else {
			const unitStart = pos;
			while (pos < len && isAsciiAlphaCode(input.charCodeAt(pos))) pos++;
			const uLen = pos - unitStart;
			if (uLen === 0) {
				unit = '';
			} else if (uLen === 2) {
				const u0 = input.charCodeAt(unitStart) | 32;
				const u1 = input.charCodeAt(unitStart + 1) | 32;
				if (u0 === 112) {
					if (u1 === 120) unit = 'px';
					else if (u1 === 116) unit = 'pt';
					else if (u1 === 99) unit = 'pc';
					else unit = input.slice(unitStart, pos).toLowerCase();
				} else if (u0 === 101) {
					if (u1 === 109) unit = 'em';
					else if (u1 === 120) unit = 'ex';
					else unit = input.slice(unitStart, pos).toLowerCase();
				} else if (u0 === 118) {
					if (u1 === 119) unit = 'vw';
					else if (u1 === 104) unit = 'vh';
					else unit = input.slice(unitStart, pos).toLowerCase();
				} else if (u0 === 99) {
					if (u1 === 109) unit = 'cm';
					else if (u1 === 104) unit = 'ch';
					else unit = input.slice(unitStart, pos).toLowerCase();
				} else if (u0 === 109 && u1 === 109) {
					unit = 'mm';
				} else if (u0 === 105 && u1 === 110) {
					unit = 'in';
				} else {
					unit = input.slice(unitStart, pos).toLowerCase();
				}
			} else if (
				uLen === 3 &&
				(input.charCodeAt(unitStart) | 32) === 114 &&
				(input.charCodeAt(unitStart + 1) | 32) === 101 &&
				(input.charCodeAt(unitStart + 2) | 32) === 109
			) {
				unit = 'rem';
			} else {
				unit = input.slice(unitStart, pos).toLowerCase();
			}
		}
		const factor = resolveComputedUnitFactor(unit, ctx);
		if (factor === null) return null;
		const val = num * factor;
		return Number.isFinite(val) ? val : null;
	};

	const val = parseAddSub();
	if (val === null) return null;
	skipWs();
	return pos === len && Number.isFinite(val) ? val : null;
}

function parseComputedLengthPx(
	raw: string,
	ctx: ComputedLengthContext,
): number | null {
	let start = 0;
	let end = raw.length;
	while (start < end) {
		const c = raw.charCodeAt(start);
		if (c === 32 || (c >= 9 && c <= 13)) start++;
		else if (c > 127) {
			raw = raw.trim();
			start = 0;
			end = raw.length;
			break;
		} else break;
	}
	while (end > start) {
		const c = raw.charCodeAt(end - 1);
		if (c === 32 || (c >= 9 && c <= 13)) end--;
		else if (c > 127) {
			raw = raw.trim();
			start = 0;
			end = raw.length;
			break;
		} else break;
	}
	const len = end - start;
	if (len === 0) return null;
	if (len === 1 && raw.charCodeAt(start) === 48) return 0;
	if (len >= 5 && raw.charCodeAt(end - 1) === 41) {
		const f0 = raw.charCodeAt(start) | 32;
		const f1 = raw.charCodeAt(start + 1) | 32;
		const f2 = raw.charCodeAt(start + 2) | 32;
		const f3 = raw.charCodeAt(start + 3);
		if (
			(f0 === 99 &&
				((f1 === 97 &&
					f2 === 108 &&
					(f3 | 32) === 99 &&
					raw.charCodeAt(start + 4) === 40) ||
					(len >= 7 &&
						f1 === 108 &&
						f2 === 97 &&
						(f3 | 32) === 109 &&
						(raw.charCodeAt(start + 4) | 32) === 112 &&
						raw.charCodeAt(start + 5) === 40))) ||
			(f0 === 109 &&
				f3 === 40 &&
				((f1 === 105 && f2 === 110) || (f1 === 97 && f2 === 120)))
		) {
			return parseComputedCalcPx(raw.slice(start, end).toLowerCase(), ctx);
		}
	}
	let i = start;
	let sign = 1;
	const c0 = raw.charCodeAt(i);
	if (c0 === 43 || c0 === 45) {
		if (c0 === 45) sign = -1;
		i++;
		if (i >= end) return null;
	}
	const intStart = i;
	let intVal = 0;
	while (i < end) {
		const c = raw.charCodeAt(i);
		if (c >= 48 && c <= 57) {
			intVal = intVal * 10 + (c - 48);
			i++;
		} else {
			break;
		}
	}
	const hasInt = i > intStart;
	let fracVal = 0;
	let fracScale = 1;
	if (i < end && raw.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < end) {
			const c = raw.charCodeAt(i);
			if (c >= 48 && c <= 57) {
				fracVal = fracVal * 10 + (c - 48);
				fracScale *= 10;
				i++;
			} else {
				break;
			}
		}
		if (i === fracStart) return null;
	} else if (!hasInt) {
		return null;
	}
	if (i === end) return null;
	const numLen = i - start;
	const num =
		numLen > 15
			? Number.parseFloat(raw.slice(start, i))
			: sign * (intVal + fracVal / fracScale);
	if (!Number.isFinite(num)) return null;
	const uLen = end - i;
	if (uLen === 1 && raw.charCodeAt(i) === 37) {
		if (ctx.pctBasePx === null) return null;
		const val = num * (ctx.pctBasePx / 100);
		return Number.isFinite(val) ? val : null;
	}
	if (uLen === 2) {
		const u0 = raw.charCodeAt(i) | 32;
		const u1 = raw.charCodeAt(i + 1) | 32;
		if (u0 === 112 && u1 === 120) return num;
		if (u0 === 101 && u1 === 109) {
			const val = num * ctx.emPx;
			return Number.isFinite(val) ? val : null;
		}
		if (u0 === 118 && u1 === 119) {
			if (ctx.vwPx === null) return null;
			const val = num * (ctx.vwPx / 100);
			return Number.isFinite(val) ? val : null;
		}
		if (u0 === 118 && u1 === 104) {
			if (ctx.vhPx === null) return null;
			const val = num * (ctx.vhPx / 100);
			return Number.isFinite(val) ? val : null;
		}
		const mapped =
			u0 === 112 && u1 === 116
				? 'pt'
				: u0 === 112 && u1 === 99
					? 'pc'
					: u0 === 99 && u1 === 109
						? 'cm'
						: u0 === 109 && u1 === 109
							? 'mm'
							: u0 === 105 && u1 === 110
								? 'in'
								: u0 === 99 && u1 === 104
									? 'ch'
									: u0 === 101 && u1 === 120
										? 'ex'
										: '';
		if (mapped) {
			const factor = resolveComputedUnitFactor(mapped, ctx);
			if (factor === null) return null;
			const val = num * factor;
			return Number.isFinite(val) ? val : null;
		}
	} else if (
		uLen === 3 &&
		(raw.charCodeAt(i) | 32) === 114 &&
		(raw.charCodeAt(i + 1) | 32) === 101 &&
		(raw.charCodeAt(i + 2) | 32) === 109
	) {
		const val = num * ctx.rootPx;
		return Number.isFinite(val) ? val : null;
	}
	let unit: string;
	if (uLen === 2) {
		const u0 = raw.charCodeAt(i) | 32;
		const u1 = raw.charCodeAt(i + 1) | 32;
		unit =
			u0 === 101 && u1 === 109
				? 'em'
				: u0 === 112 && u1 === 120
					? 'px'
					: u0 === 118 && u1 === 119
						? 'vw'
						: u0 === 118 && u1 === 104
							? 'vh'
							: u0 === 101 && u1 === 120
								? 'ex'
								: u0 === 99 && u1 === 104
									? 'ch'
									: u0 === 99 && u1 === 109
										? 'cm'
										: u0 === 109 && u1 === 109
											? 'mm'
											: u0 === 105 && u1 === 110
												? 'in'
												: u0 === 112 && u1 === 116
													? 'pt'
													: u0 === 112 && u1 === 99
														? 'pc'
														: raw.slice(i, end).toLowerCase();
	} else {
		unit = raw.slice(i, end).toLowerCase();
	}
	if (!isComputedLengthUnit(unit)) return null;
	const factor = resolveComputedUnitFactor(unit, ctx);
	if (factor === null) return null;
	const val = num * factor;
	return Number.isFinite(val) ? val : null;
}

function lookupRawFromNode(
	startNode: CachedStyleNode,
	key: string,
): string | undefined {
	const inheritable = key.startsWith('--') || isInheritedProperty(key);
	let cur: CachedStyleNode | null = startNode;
	while (cur) {
		const val = cur.own.get(key);
		if (val !== undefined) {
			const trimmed = val.trim();
			const len = trimmed.length;
			if (len === 7) {
				if (
					trimmed === 'inherit' ||
					((trimmed.charCodeAt(0) | 32) === 105 &&
						trimmed.toLowerCase() === 'inherit')
				) {
					cur = cur.parent;
					continue;
				}
			} else if (len === 5) {
				if (
					trimmed === 'unset' ||
					((trimmed.charCodeAt(0) | 32) === 117 &&
						trimmed.toLowerCase() === 'unset')
				) {
					if (!inheritable) {
						if (key === 'display') return 'inline';
						return Object.prototype.hasOwnProperty.call(CSS_INITIAL_VALUES, key)
							? CSS_INITIAL_VALUES[key]
							: undefined;
					}
					cur = cur.parent;
					continue;
				}
			}
			return val;
		}
		if (!inheritable) return undefined;
		cur = cur.parent;
	}
	return undefined;
}

function resolveFontSizePxAtNode(
	raw: string,
	parentPx: number,
	rootPx: number,
	vwPx: number,
	vhPx: number,
): number | null {
	const rawLen = raw.length;
	if (rawLen > 0) {
		const c0 = raw.charCodeAt(0);
		if (c0 >= 48 && c0 <= 57) {
			return parseComputedLengthPx(raw, {
				rootPx,
				emPx: parentPx,
				pctBasePx: parentPx,
				vwPx,
				vhPx,
			});
		}
	}
	const lower = raw.trim().toLowerCase();
	if (!lower) return null;
	if (lower === 'inherit' || lower === 'unset' || lower === 'revert') {
		return parentPx;
	}
	if (lower === 'initial') return 16;
	if (lower === 'smaller') return parentPx / 1.2;
	if (lower === 'larger') return parentPx * 1.2;
	const kw = rootFontSizeKeywordPx(lower);
	if (kw) {
		const n = Number.parseFloat(kw);
		return Number.isFinite(n) ? n : null;
	}
	return parseComputedLengthPx(lower, {
		rootPx,
		emPx: parentPx,
		pctBasePx: parentPx,
		vwPx,
		vhPx,
	});
}

const MAX_COMPILED_SINGLE_SHEET_BYTES = 128 * 1024;
const MAX_COMPILED_TOTAL_SHEET_BYTES = 384 * 1024;
const MAX_FAST_CUSTOM_PROP_MATCHES = 256;
const MAX_FAST_CUSTOM_PROP_DECLS = 4096;
const MAX_FAST_CUSTOM_PROP_BLOCK_BYTES = 128 * 1024;
const MAX_FAST_CUSTOM_PROP_SELECTOR_SCAN = 512;
const ROOT_CUSTOM_PROP_TARGETS = [':root', 'html', 'body'] as const;

function isAsciiWs(ch: number): boolean {
	return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12;
}

function skipWsAndCommentsForward(
	css: string,
	pos: number,
	limit: number,
): number {
	let i = pos;
	while (i < limit) {
		const ch = css.charCodeAt(i);
		if (isAsciiWs(ch)) {
			i++;
			continue;
		}
		if (ch === 47 && i + 1 < limit && css.charCodeAt(i + 1) === 42) {
			const end = css.indexOf('*/', i + 2);
			if (end < 0 || end + 2 > limit) return limit;
			i = end + 2;
			continue;
		}
		break;
	}
	return i;
}

function isStandaloneTargetBefore(css: string, matchStart: number): boolean {
	let i = matchStart - 1;
	while (i >= 0) {
		const ch = css.charCodeAt(i);
		if (isAsciiWs(ch)) {
			i--;
			continue;
		}
		if (ch === 47 && i > 0 && css.charCodeAt(i - 1) === 42) {
			const start = css.lastIndexOf('/*', i - 2);
			if (start < 0) return true;
			i = start - 1;
			continue;
		}
		return ch === 44 || ch === 123 || ch === 125 || ch === 59;
	}
	return true;
}

function findTargetBlockOpenBrace(css: string, afterIdx: number): number {
	const len = css.length;
	const limit = Math.min(len, afterIdx + MAX_FAST_CUSTOM_PROP_SELECTOR_SCAN);
	let i = skipWsAndCommentsForward(css, afterIdx, limit);
	if (i >= limit) return -1;
	const first = css.charCodeAt(i);
	if (first === 123) return i;
	if (first !== 44) return -1;
	i++;
	while (i < limit) {
		const ch = css.charCodeAt(i);
		if (ch === 123) return i;
		if (ch === 125 || ch === 59) return -1;
		if (ch === 47 && i + 1 < limit && css.charCodeAt(i + 1) === 42) {
			const end = css.indexOf('*/', i + 2);
			if (end < 0 || end + 2 > limit) return -1;
			i = end + 2;
			continue;
		}
		if (ch === 34 || ch === 39) {
			i++;
			while (i < limit) {
				const q = css.charCodeAt(i);
				if (q === 92) {
					i += 2;
					continue;
				}
				if (q === ch) {
					i++;
					break;
				}
				i++;
			}
			continue;
		}
		i++;
	}
	return -1;
}

function parseCustomPropDeclaration(raw: string, out: CSSDeclaration[]): void {
	const len = raw.length;
	const start = skipWsAndCommentsForward(raw, 0, len);
	if (
		start + 2 >= len ||
		raw.charCodeAt(start) !== 45 ||
		raw.charCodeAt(start + 1) !== 45
	) {
		return;
	}
	const colon = raw.indexOf(':', start + 2);
	if (colon < 0) return;
	const property = raw.slice(start, colon).trim();
	if (property.length <= 2) return;
	let value = raw.slice(colon + 1);
	if (value.includes('/*')) {
		let stripped = '';
		let pos = 0;
		while (pos < value.length) {
			const cStart = value.indexOf('/*', pos);
			if (cStart < 0) {
				stripped += value.slice(pos);
				break;
			}
			stripped += value.slice(pos, cStart);
			const cEnd = value.indexOf('*/', cStart + 2);
			if (cEnd < 0) break;
			pos = cEnd + 2;
		}
		value = stripped;
	}
	value = value.trim();
	let important = false;
	const vLen = value.length;
	if (vLen >= 10 && (value.charCodeAt(vLen - 1) | 32) === 116) {
		if (
			value.charCodeAt(vLen - 10) === 33 &&
			(value.charCodeAt(vLen - 9) | 32) === 105 &&
			(value.charCodeAt(vLen - 8) | 32) === 109 &&
			(value.charCodeAt(vLen - 7) | 32) === 112 &&
			(value.charCodeAt(vLen - 6) | 32) === 111 &&
			(value.charCodeAt(vLen - 5) | 32) === 114 &&
			(value.charCodeAt(vLen - 4) | 32) === 116 &&
			(value.charCodeAt(vLen - 3) | 32) === 97 &&
			(value.charCodeAt(vLen - 2) | 32) === 110
		) {
			important = true;
			let end = vLen - 10;
			while (end > 0) {
				const c = value.charCodeAt(end - 1);
				if (
					c === 32 ||
					(c >= 9 && c <= 13) ||
					c === 160 ||
					c === 0xfeff ||
					(c >= 0x2000 && c <= 0x200a) ||
					c === 0x1680 ||
					c === 0x2028 ||
					c === 0x2029 ||
					c === 0x202f ||
					c === 0x205f ||
					c === 0x3000
				) {
					end--;
				} else {
					break;
				}
			}
			value = value.slice(0, end);
		} else {
			const bang = value.lastIndexOf('!');
			if (bang >= 0) {
				let s = bang + 1;
				let e = value.length;
				let nonAscii = false;
				while (s < e) {
					const c = value.charCodeAt(s);
					if (c === 32 || (c >= 9 && c <= 13)) s++;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				while (e > s) {
					const c = value.charCodeAt(e - 1);
					if (c === 32 || (c >= 9 && c <= 13)) e--;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				let isImp = false;
				if (nonAscii) {
					isImp =
						value
							.slice(bang + 1)
							.trim()
							.toLowerCase() === 'important';
				} else if (e - s === 9) {
					isImp =
						(value.charCodeAt(s) | 32) === 105 &&
						(value.charCodeAt(s + 1) | 32) === 109 &&
						(value.charCodeAt(s + 2) | 32) === 112 &&
						(value.charCodeAt(s + 3) | 32) === 111 &&
						(value.charCodeAt(s + 4) | 32) === 114 &&
						(value.charCodeAt(s + 5) | 32) === 116 &&
						(value.charCodeAt(s + 6) | 32) === 97 &&
						(value.charCodeAt(s + 7) | 32) === 110 &&
						(value.charCodeAt(s + 8) | 32) === 116;
				}
				if (isImp) {
					important = true;
					value = value.slice(0, bang).trim();
				}
			}
		}
	}
	out.push({ property, value, important });
}

function extractCustomPropsFromBlock(
	css: string,
	openBrace: number,
	maxDecls: number,
): CSSDeclaration[] {
	const blockStart = openBrace + 1;
	const limit = Math.min(
		css.length,
		blockStart + MAX_FAST_CUSTOM_PROP_BLOCK_BYTES,
	);
	const firstDash = css.indexOf('--', blockStart);
	if (firstDash < 0 || firstDash >= limit) return [];
	const declarations: CSSDeclaration[] = [];
	let i = blockStart;
	let declStart = blockStart;
	let braceDepth = 0;
	let parenDepth = 0;
	let quote = 0;

	while (i < limit && declarations.length < maxDecls) {
		const ch = css.charCodeAt(i);
		if (quote !== 0) {
			if (ch === 92) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = 0;
			i++;
			continue;
		}
		if (ch === 47 && i + 1 < limit && css.charCodeAt(i + 1) === 42) {
			const end = css.indexOf('*/', i + 2);
			if (end < 0 || end + 2 > limit) break;
			i = end + 2;
			continue;
		}
		if (ch === 34 || ch === 39) {
			quote = ch;
			i++;
			continue;
		}
		if (ch === 40) {
			parenDepth++;
			i++;
			continue;
		}
		if (ch === 41) {
			if (parenDepth > 0) parenDepth--;
			i++;
			continue;
		}
		if (ch === 123) {
			braceDepth++;
			i++;
			continue;
		}
		if (ch === 125) {
			if (braceDepth === 0) {
				if (i > declStart) {
					parseCustomPropDeclaration(css.slice(declStart, i), declarations);
				}
				break;
			}
			braceDepth--;
			i++;
			if (braceDepth === 0) declStart = i;
			continue;
		}
		if (ch === 59 && braceDepth === 0 && parenDepth === 0) {
			if (i > declStart) {
				parseCustomPropDeclaration(css.slice(declStart, i), declarations);
			}
			declStart = i + 1;
		}
		i++;
	}
	return declarations;
}

function extractRootCustomPropRules(
	css: string,
	sheetId: number,
	nextOrder: () => number,
): CompiledRule[] {
	const blockMasks = new Map<number, number>();
	for (let t = 0; t < ROOT_CUSTOM_PROP_TARGETS.length; t++) {
		const target = ROOT_CUSTOM_PROP_TARGETS[t];
		const bit = 1 << t;
		let pos = 0;
		let matches = 0;
		while (matches < MAX_FAST_CUSTOM_PROP_MATCHES) {
			const idx = css.indexOf(target, pos);
			if (idx < 0) break;
			pos = idx + target.length;
			if (!isStandaloneTargetBefore(css, idx)) continue;
			const openBrace = findTargetBlockOpenBrace(css, pos);
			if (openBrace < 0) continue;
			const prev = blockMasks.get(openBrace) ?? 0;
			if (prev === 0 && blockMasks.size >= MAX_FAST_CUSTOM_PROP_MATCHES) {
				break;
			}
			blockMasks.set(openBrace, prev | bit);
			matches++;
		}
	}
	if (blockMasks.size === 0) return [];

	let openBraces: number[];
	if (blockMasks.size === 1) {
		openBraces = [blockMasks.keys().next().value!];
	} else {
		openBraces = new Array<number>(blockMasks.size);
		let braceIdx = 0;
		for (const openBrace of blockMasks.keys()) {
			openBraces[braceIdx++] = openBrace;
		}
	}
	if (openBraces.length > 1) {
		let sorted = true;
		let prev = openBraces[0];
		for (let i = 1; i < openBraces.length; i++) {
			const cur = openBraces[i];
			if (cur < prev) {
				sorted = false;
				break;
			}
			prev = cur;
		}
		if (!sorted) openBraces.sort((a, b) => a - b);
	}
	const compiled: CompiledRule[] = [];
	let totalDecls = 0;
	for (let i = 0; i < openBraces.length; i++) {
		if (totalDecls >= MAX_FAST_CUSTOM_PROP_DECLS) break;
		const openBrace = openBraces[i];
		const declarations = extractCustomPropsFromBlock(
			css,
			openBrace,
			MAX_FAST_CUSTOM_PROP_DECLS - totalDecls,
		);
		if (declarations.length === 0) continue;
		const mask = blockMasks.get(openBrace)!;
		let selectorText = '';
		for (let t = 0; t < ROOT_CUSTOM_PROP_TARGETS.length; t++) {
			if ((mask & (1 << t)) !== 0) {
				selectorText = selectorText
					? `${selectorText}, ${ROOT_CUSTOM_PROP_TARGETS[t]}`
					: ROOT_CUSTOM_PROP_TARGETS[t];
			}
		}
		let parsedSelectors: ComplexSelector[];
		try {
			parsedSelectors = parseSelectorList(selectorText);
		} catch {
			continue;
		}
		compiled.push({
			sheetId,
			order: nextOrder(),
			media: null,
			layerOrder: Number.POSITIVE_INFINITY,
			selectorText,
			parsedSelectors,
			declarations,
			hasRelational: false,
		});
		totalDecls += declarations.length;
	}
	return compiled;
}

export class ScopedStyleEngine {
	readonly instanceId: string;
	private mediaEnv: MediaQueryEnv;
	private nextSheetId = 1;
	private nextOrder = 1;
	private nextLayerRank = 1;
	private sheetGeneration = 0;
	private hasUncompiledSheets = false;
	private compiledRuleBytes = 0;
	private totalHasRules = 0;
	private readonly hasRuleSheets: SheetEntry[] = [];
	private readonly layerOrder = new Map<string, number>();
	private readonly mediaEvalCache = new Map<string, boolean>();
	private readonly styleCache = new WeakMap<VirtualElement, CachedStyleNode>();
	private readonly hasRuleCache = new WeakMap<
		VirtualElement,
		{
			domVer: number;
			sheetGen: number;
			activeEl: VirtualElement | null;
			matched: MatchedRule[] | null;
		}
	>();
	private readonly sheets = new Map<number, SheetEntry>();
	private customPropScanCacheGen = -1;
	private readonly customPropScanCache = new Map<string, CompiledRule[]>();

	private scanUncompiledCustomPropRules(prop: string): CompiledRule[] {
		if (this.customPropScanCacheGen !== this.sheetGeneration) {
			this.customPropScanCache.clear();
			this.customPropScanCacheGen = this.sheetGeneration;
		}
		const cached = this.customPropScanCache.get(prop);
		if (cached !== undefined) return cached;
		const rules: CompiledRule[] = [];
		const propLen = prop.length;
		for (const entry of this.sheets.values()) {
			if (entry.index === null) this.ensureSheetCompiled(entry);
			if (entry.rules !== null) continue;
			const css = entry.rawCss;
			let pos = 0;
			let matches = 0;
			while (matches < MAX_FAST_CUSTOM_PROP_MATCHES) {
				const idx = css.indexOf(prop, pos);
				if (idx < 0) break;
				pos = idx + propLen;
				const prevCh = idx > 0 ? css.charCodeAt(idx - 1) : 0;
				if (
					prevCh !== 123 && // {
					prevCh !== 59 && // ;
					prevCh !== 32 &&
					prevCh !== 9 &&
					prevCh !== 10 &&
					prevCh !== 13 &&
					prevCh !== 47 // /
				) {
					continue;
				}
				let colon = pos;
				while (
					colon < css.length &&
					(css.charCodeAt(colon) === 32 ||
						css.charCodeAt(colon) === 9 ||
						css.charCodeAt(colon) === 10 ||
						css.charCodeAt(colon) === 13)
				) {
					colon++;
				}
				if (colon >= css.length || css.charCodeAt(colon) !== 58) continue;
				const valStart = colon + 1;
				let valEnd = valStart;
				let depth = 0;
				let quote = 0;
				while (valEnd < css.length) {
					const ch = css.charCodeAt(valEnd);
					if (quote !== 0) {
						if (ch === 92 && valEnd + 1 < css.length) {
							valEnd += 2;
							continue;
						}
						if (ch === quote) quote = 0;
						valEnd++;
						continue;
					}
					if (ch === 34 || ch === 39) {
						quote = ch;
						valEnd++;
						continue;
					}
					if (ch === 40) depth++;
					else if (ch === 41 && depth > 0) depth--;
					else if (depth === 0 && (ch === 59 || ch === 125)) break;
					valEnd++;
				}
				const rawVal = css.slice(valStart, valEnd).trim();
				if (!rawVal) continue;
				let isImportant = false;
				let value = rawVal;
				const rvLen = rawVal.length;
				if (rvLen >= 10) {
					const impAt = rvLen - 9;
					if (
						(rawVal.charCodeAt(impAt) | 32) === 105 &&
						(rawVal.charCodeAt(impAt + 1) | 32) === 109 &&
						(rawVal.charCodeAt(impAt + 2) | 32) === 112 &&
						(rawVal.charCodeAt(impAt + 3) | 32) === 111 &&
						(rawVal.charCodeAt(impAt + 4) | 32) === 114 &&
						(rawVal.charCodeAt(impAt + 5) | 32) === 116 &&
						(rawVal.charCodeAt(impAt + 6) | 32) === 97 &&
						(rawVal.charCodeAt(impAt + 7) | 32) === 110 &&
						(rawVal.charCodeAt(impAt + 8) | 32) === 116
					) {
						let bang = impAt - 1;
						let nonAsciiWs = false;
						while (bang >= 0) {
							const c = rawVal.charCodeAt(bang);
							if (c > 127) {
								nonAsciiWs = true;
								break;
							}
							if (c !== 32 && (c < 9 || c > 13)) break;
							bang--;
						}
						if (nonAsciiWs) {
							const importantMatch = IMPORTANT_TAIL_RE.exec(rawVal);
							isImportant = importantMatch !== null;
							if (importantMatch)
								value = rawVal.slice(0, importantMatch.index).trim();
						} else if (bang >= 0 && rawVal.charCodeAt(bang) === 33) {
							isImportant = true;
							value = rawVal.slice(0, bang).trim();
						}
					}
				}
				if (!value) continue;
				// Walk backwards to the enclosing '{' and its selector preamble.
				let openBrace = -1;
				let bDepth = 0;
				for (let j = idx - 1; j >= 0; j--) {
					const ch = css.charCodeAt(j);
					if (ch === 125) bDepth++;
					else if (ch === 123) {
						if (bDepth === 0) {
							openBrace = j;
							break;
						}
						bDepth--;
					}
				}
				if (openBrace < 0) continue;
				let selStart = openBrace;
				for (let j = openBrace - 1; j >= 0; j--) {
					const ch = css.charCodeAt(j);
					if (ch === 125 || ch === 123 || ch === 59) {
						selStart = j + 1;
						break;
					}
					if (j === 0) selStart = 0;
				}
				const rawSelector = css.slice(selStart, openBrace);
				const selectorText = stripCssComments(rawSelector).trim();
				if (!selectorText || selectorText.startsWith('@')) continue;
				let parsedSelectors: ComplexSelector[];
				try {
					parsedSelectors = parseSelectorList(selectorText);
				} catch {
					continue;
				}
				rules.push({
					sheetId: entry.sheetId,
					order: entry.sheetId * 1_000_000 + openBrace,
					media: null,
					layerOrder: Number.POSITIVE_INFINITY,
					selectorText,
					parsedSelectors,
					declarations: [{ property: prop, value, important: isImportant }],
					hasRelational: false,
				});
				matches++;
			}
		}
		this.customPropScanCache.set(prop, rules);
		return rules;
	}

	private resolveUncompiledCustomProp(
		el: VirtualElement,
		prop: string,
	): string | undefined {
		const rules = this.scanUncompiledCustomPropRules(prop);
		if (rules.length === 0) return undefined;
		let cur: VirtualElement | null = el;
		while (cur) {
			let bestVal: string | undefined;
			let bestImportant = false;
			let bestSpec: Specificity = [0, 0, 0];
			let bestOrder = -1;
			for (let i = 0; i < rules.length; i++) {
				const rule = rules[i];
				const decls = getCompiledRuleDeclarations(rule);
				if (decls.length === 0) continue;
				const decl = decls[0];
				for (let s = 0; s < rule.parsedSelectors.length; s++) {
					const sel = rule.parsedSelectors[s];
					if (!matchesComplex(cur, sel)) continue;
					const spec = complexSpecificity(sel);
					if (
						bestVal === undefined ||
						(decl.important && !bestImportant) ||
						(decl.important === bestImportant &&
							(compareSpecificity(spec, bestSpec) > 0 ||
								(compareSpecificity(spec, bestSpec) === 0 &&
									rule.order >= bestOrder)))
					) {
						bestVal = decl.value;
						bestImportant = decl.important;
						bestSpec = spec;
						bestOrder = rule.order;
					}
				}
			}
			if (bestVal !== undefined) return bestVal;
			cur = cur.parentElement;
		}
		return undefined;
	}

	private registerLayer(name: string): number {
		if (!name) {
			return this.nextLayerRank++;
		}
		const existing = this.layerOrder.get(name);
		if (existing !== undefined) return existing;
		const rank = this.nextLayerRank++;
		this.layerOrder.set(name, rank);
		return rank;
	}

	constructor(instanceId: string, mediaEnv: Partial<MediaQueryEnv> = {}) {
		this.instanceId = instanceId;
		this.mediaEnv = { ...DEFAULT_MEDIA_ENV, ...mediaEnv };
	}

	setMediaEnv(env: Partial<MediaQueryEnv>): void {
		this.mediaEnv = { ...this.mediaEnv, ...env };
		this.mediaEvalCache.clear();
		this.sheetGeneration++;
	}

	private ensureSheetScoped(entry: SheetEntry): ScopedCSSResult {
		if (entry.scoped !== null) return entry.scoped;
		const scoped = scopeCSS(entry.rawCss, {
			instanceId: this.instanceId,
			baseUrl: entry.options.baseUrl,
			resolveUrl: entry.options.resolveUrl,
			namespaceCustomProps: entry.options.namespaceCustomProps,
			scopeViewportUnits: entry.options.scopeViewportUnits,
		});
		entry.scoped = scoped;
		return scoped;
	}

	hasLargeUncompiledSheets(): boolean {
		if (!this.hasUncompiledSheets) return false;
		for (const entry of this.sheets.values()) {
			if (
				entry.index === null &&
				entry.rawCss.length > MAX_COMPILED_SINGLE_SHEET_BYTES
			) {
				return true;
			}
		}
		return false;
	}

	private ensureSheetCompiled(entry: SheetEntry): SheetRuleIndex {
		if (entry.index !== null) {
			return entry.index;
		}
		/* Skip pure-JS AST compilation (and scoping when not needed for rule matching)
		 * on huge stylesheets (e.g. YouTube 3.19 MB CSS) so getComputedStyle never
		 * stalls js2wasm; ShadowFrame still scopes the sheet on demand via getScopedSheetCss.
		 * Still run a bounded linear scan for custom properties on :root/html/body so
		 * theme/version checks (e.g. Cloudscape --awsui-version-info-*) keep working. */
		if (
			entry.rawCss.length > MAX_COMPILED_SINGLE_SHEET_BYTES ||
			this.compiledRuleBytes + entry.rawCss.length >
				MAX_COMPILED_TOTAL_SHEET_BYTES
		) {
			const rootRules = extractRootCustomPropRules(
				entry.rawCss,
				entry.sheetId,
				() => this.nextOrder++,
			);
			entry.rules = null;
			entry.index = indexCompiledRules(rootRules);
			return entry.index;
		}

		const compiled: CompiledRule[] = [];
		const pushRule = (
			selectorText: string,
			declarations: CSSDeclaration[],
			media: string | null,
			layerOrder: number,
		): void => {
			if (declarations.length === 0) return;
			let parsedSelectors: ComplexSelector[];
			try {
				parsedSelectors = parseSelectorList(selectorText);
			} catch {
				return;
			}
			compiled.push({
				sheetId: entry.sheetId,
				order: this.nextOrder++,
				media,
				layerOrder,
				selectorText,
				parsedSelectors,
				declarations,
				hasRelational: selectorText.includes(':has('),
			});
		};
		const pushLazyRule = (
			selectorText: string,
			declSource: string,
			declStart: number,
			declEnd: number,
			media: string | null,
			layerOrder: number,
		): void => {
			if (declEnd <= declStart) return;
			let parsedSelectors: ComplexSelector[];
			try {
				parsedSelectors = parseSelectorList(selectorText);
			} catch {
				return;
			}
			compiled.push({
				sheetId: entry.sheetId,
				order: this.nextOrder++,
				media,
				layerOrder,
				selectorText,
				parsedSelectors,
				declarations: null,
				declSource,
				declStart,
				declEnd,
				hasRelational: selectorText.includes(':has('),
			});
		};
		const compileList = (
			list: CSSRuleNode[],
			media: string | null,
			layerRank: number,
			layerPrefix: string | null,
			parentSelector: string | null,
			parentIsScope: boolean,
		): void => {
			for (const node of list) {
				if (node.type === 'style') {
					const rawSel = node.selectorText.trim();
					const effectiveSel = parentSelector
						? resolveNestedSelector(parentSelector, rawSel, parentIsScope)
						: rawSel;
					pushRule(effectiveSel, node.declarations, media, layerRank);
					if (node.nestedRules && node.nestedRules.length > 0) {
						compileList(
							node.nestedRules,
							media,
							layerRank,
							layerPrefix,
							effectiveSel,
							false,
						);
					}
				} else if (node.name === 'media' && (node.block || node.declarations)) {
					const nextMedia = media
						? `${media} and ${node.prelude}`
						: node.prelude;
					if (parentSelector && node.declarations) {
						pushRule(parentSelector, node.declarations, nextMedia, layerRank);
					}
					if (node.block) {
						compileList(
							node.block,
							nextMedia,
							layerRank,
							layerPrefix,
							parentSelector,
							parentIsScope,
						);
					}
				} else if (node.name === 'layer') {
					if (node.block) {
						const rawName = node.prelude.trim();
						let nextPrefix = layerPrefix;
						let nextRank: number;
						if (rawName) {
							const fullName = layerPrefix
								? `${layerPrefix}.${rawName}`
								: rawName;
							nextPrefix = fullName;
							nextRank = this.registerLayer(fullName);
						} else {
							nextRank = this.registerLayer('');
						}
						compileList(
							node.block,
							media,
							nextRank,
							nextPrefix,
							parentSelector,
							parentIsScope,
						);
					} else if (node.prelude.trim()) {
						for (const raw of splitTopLevelByComma(node.prelude)) {
							const trimmed = raw.trim();
							if (!trimmed) continue;
							const fullName = layerPrefix
								? `${layerPrefix}.${trimmed}`
								: trimmed;
							this.registerLayer(fullName);
						}
					}
				} else if (
					(node.name === 'supports' ||
						node.name === 'scope' ||
						node.name === 'container' ||
						node.name === 'starting-style') &&
					(node.block || node.declarations)
				) {
					const isScope = node.name === 'scope';
					const scopeSel = isScope
						? (extractScopeRootSelector(node.prelude) ?? parentSelector)
						: parentSelector;
					if (scopeSel && node.declarations) {
						pushRule(scopeSel, node.declarations, media, layerRank);
					}
					if (node.block) {
						compileList(
							node.block,
							media,
							layerRank,
							layerPrefix,
							scopeSel,
							isScope,
						);
					}
				}
			}
		};

		/* Compile directly from entry.rawCss in a single pass instead of calling
		 * ensureSheetScoped() (which runs scopedCss.wasm, populates scopeCssCache,
		 * and permanently retains a full CSSRuleNode[] AST on entry.scoped.rules). */
		const clean = decodeCssEscapes(stripComments(entry.rawCss), false);
		const compileRange = (
			rangeStart: number,
			rangeEnd: number,
			media: string | null,
			layerRank: number,
			layerPrefix: string | null,
			parentSelector: string | null,
			parentIsScope: boolean,
		): void => {
			let pos = rangeStart;
			while (pos < rangeEnd) {
				while (pos < rangeEnd && isCssSpaceCode(clean.charCodeAt(pos))) pos++;
				if (pos >= rangeEnd) break;

				if (clean.charCodeAt(pos) === 64) {
					let i = pos + 1;
					let hasUpper = false;
					while (i < rangeEnd) {
						const ic = clean.charCodeAt(i);
						if (!isIdentCharCode(ic)) break;
						if (ic >= 65 && ic <= 90) hasUpper = true;
						i++;
					}
					const rawName = clean.slice(pos + 1, i);
					const name = hasUpper ? rawName.toLowerCase() : rawName;
					let quote = 0;
					let j = i;
					while (j < rangeEnd) {
						const c = clean.charCodeAt(j);
						if (quote !== 0) {
							if (c === 92) j++;
							else if (c === quote) quote = 0;
							j++;
							continue;
						}
						if (c === 92 && j + 1 < rangeEnd) {
							j += 2;
							continue;
						}
						if (c === 34 || c === 39) {
							quote = c;
						} else if (c === 59 || c === 123) {
							break;
						}
						j++;
					}

					if (j >= rangeEnd || clean.charCodeAt(j) === 59) {
						if (name === 'layer') {
							const prelude = clean.slice(i, j).trim();
							if (prelude) {
								for (const raw of splitTopLevelByComma(prelude)) {
									const trimmed = raw.trim();
									if (!trimmed) continue;
									const fullName = layerPrefix
										? `${layerPrefix}.${trimmed}`
										: trimmed;
									this.registerLayer(fullName);
								}
							}
						}
						pos = j + 1;
						continue;
					}

					if (name === 'scope') {
						const prelude = clean.slice(i, j).trim();
						const childDecls: CSSDeclaration[] = [];
						const childNested: CSSRuleNode[] = [];
						const closeIdx = parseStyleBody(clean, j, childDecls, childNested);
						pos = closeIdx + 1;
						const scopeSel =
							extractScopeRootSelector(prelude) ?? parentSelector;
						if (scopeSel && childDecls.length > 0) {
							pushRule(scopeSel, childDecls, media, layerRank);
						}
						if (childNested.length > 0) {
							compileList(
								childNested,
								media,
								layerRank,
								layerPrefix,
								scopeSel,
								true,
							);
						}
						continue;
					}

					const closeIdx = findMatchingBrace(clean, j, rangeEnd);
					pos = closeIdx + 1;

					if (name === 'media') {
						const prelude = clean.slice(i, j).trim();
						const nextMedia = media ? `${media} and ${prelude}` : prelude;
						compileRange(
							j + 1,
							closeIdx,
							nextMedia,
							layerRank,
							layerPrefix,
							parentSelector,
							parentIsScope,
						);
					} else if (name === 'layer') {
						const rawName = clean.slice(i, j).trim();
						let nextPrefix = layerPrefix;
						let nextRank: number;
						if (rawName) {
							const fullName = layerPrefix
								? `${layerPrefix}.${rawName}`
								: rawName;
							nextPrefix = fullName;
							nextRank = this.registerLayer(fullName);
						} else {
							nextRank = this.registerLayer('');
						}
						compileRange(
							j + 1,
							closeIdx,
							media,
							nextRank,
							nextPrefix,
							parentSelector,
							parentIsScope,
						);
					} else if (
						name === 'supports' ||
						name === 'container' ||
						name === 'starting-style'
					) {
						compileRange(
							j + 1,
							closeIdx,
							media,
							layerRank,
							layerPrefix,
							parentSelector,
							parentIsScope,
						);
					}
					// @keyframes, @font-face, @page, @property, and other non-style
					// at-rules are skipped without slicing or parsing declarations.
					continue;
				}

				// Standard style rule: selector { declarations }
				let j = pos;
				let quote = 0;
				while (j < rangeEnd) {
					const c = clean.charCodeAt(j);
					if (quote !== 0) {
						if (c === 92) j++;
						else if (c === quote) quote = 0;
						j++;
						continue;
					}
					if (c === 92 && j + 1 < rangeEnd) {
						j += 2;
						continue;
					}
					if (c === 34 || c === 39) quote = c;
					else if (c === 123) break;
					j++;
				}
				if (j >= rangeEnd) break;

				const selStart = pos;
				let selEnd = j;
				while (
					selEnd > selStart &&
					isCssSpaceCode(clean.charCodeAt(selEnd - 1))
				) {
					selEnd--;
				}

				if (selEnd > selStart) {
					// Fast path for flat style rules (no nested `{` inside body):
					// defer declaration parsing until a selector actually matches.
					let closeIdx = -1;
					let hasNested = false;
					let bQuote = 0;
					for (let k = j + 1; k < rangeEnd; k++) {
						const ch = clean.charCodeAt(k);
						if (bQuote !== 0) {
							if (ch === 92) k++;
							else if (ch === bQuote) bQuote = 0;
							continue;
						}
						if (ch === 92 && k + 1 < rangeEnd) {
							k++;
							continue;
						}
						if (ch === 34 || ch === 39) bQuote = ch;
						else if (ch === 123) {
							hasNested = true;
							break;
						} else if (ch === 125) {
							closeIdx = k;
							break;
						}
					}

					if (!hasNested) {
						const bodyEnd = closeIdx >= 0 ? closeIdx : rangeEnd;
						pos = bodyEnd + 1;
						let dStart = j + 1;
						let dEnd = bodyEnd;
						while (dStart < dEnd && isCssSpaceCode(clean.charCodeAt(dStart))) {
							dStart++;
						}
						while (
							dEnd > dStart &&
							isCssSpaceCode(clean.charCodeAt(dEnd - 1))
						) {
							dEnd--;
						}
						if (dEnd > dStart) {
							const rawSel = clean.slice(selStart, selEnd);
							const effectiveSel = parentSelector
								? resolveNestedSelector(parentSelector, rawSel, parentIsScope)
								: rawSel;
							pushLazyRule(effectiveSel, clean, dStart, dEnd, media, layerRank);
						}
						continue;
					}

					const declarations: CSSDeclaration[] = [];
					const nestedRules: CSSRuleNode[] = [];
					const nestedCloseIdx = parseStyleBody(
						clean,
						j,
						declarations,
						nestedRules,
					);
					pos = nestedCloseIdx + 1;
					if (declarations.length > 0 || nestedRules.length > 0) {
						const rawSel = clean.slice(selStart, selEnd);
						const effectiveSel = parentSelector
							? resolveNestedSelector(parentSelector, rawSel, parentIsScope)
							: rawSel;
						if (declarations.length > 0) {
							pushRule(effectiveSel, declarations, media, layerRank);
						}
						if (nestedRules.length > 0) {
							compileList(
								nestedRules,
								media,
								layerRank,
								layerPrefix,
								effectiveSel,
								false,
							);
						}
					}
				} else {
					pos = findMatchingBrace(clean, j, rangeEnd) + 1;
				}
			}
		};

		compileRange(
			0,
			clean.length,
			null,
			Number.POSITIVE_INFINITY,
			null,
			null,
			false,
		);

		const index = indexCompiledRules(compiled);
		if (index.hasRules.length > 0) {
			this.totalHasRules += index.hasRules.length;
			this.hasRuleSheets.push(entry);
		}
		this.compiledRuleBytes += entry.rawCss.length;
		entry.rules = null;
		entry.index = index;
		return index;
	}

	private ensureAllSheetsCompiled(): void {
		if (!this.hasUncompiledSheets) return;
		for (const entry of this.sheets.values()) {
			if (entry.index === null) {
				this.ensureSheetCompiled(entry);
			}
		}
		this.hasUncompiledSheets = false;
	}

	addStylesheet(
		css: string,
		options: {
			baseUrl?: string;
			resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
			namespaceCustomProps?: boolean;
			scopeViewportUnits?: boolean;
		} = {},
	): { sheetId: number; scoped: ScopedCSSResult } {
		const sheetId = this.nextSheetId++;
		const entry: SheetEntry = {
			sheetId,
			rawCss: css,
			options,
			scoped: null,
			rules: null,
			index: null,
		};
		this.sheets.set(sheetId, entry);
		this.hasUncompiledSheets = true;
		this.sheetGeneration++;
		const getScoped = () => this.ensureSheetScoped(entry);
		return {
			sheetId,
			get scoped(): ScopedCSSResult {
				return getScoped();
			},
		};
	}

	reserveStylesheet(): number {
		const sheetId = this.nextSheetId++;
		const entry: SheetEntry = {
			sheetId,
			rawCss: '',
			options: {},
			scoped: null,
			rules: null,
			index: null,
		};
		this.sheets.set(sheetId, entry);
		return sheetId;
	}

	updateStylesheet(
		sheetId: number,
		css: string,
		options: {
			baseUrl?: string;
			resolveUrl?: (rawUrl: string, baseUrl?: string) => string;
			namespaceCustomProps?: boolean;
			scopeViewportUnits?: boolean;
		} = {},
	): { sheetId: number; scoped: ScopedCSSResult } {
		const existing = this.sheets.get(sheetId);
		if (existing) {
			if (existing.index !== null && existing.index.hasRules.length > 0) {
				this.totalHasRules = Math.max(
					0,
					this.totalHasRules - existing.index.hasRules.length,
				);
				const pos = this.hasRuleSheets.indexOf(existing);
				if (pos !== -1) this.hasRuleSheets.splice(pos, 1);
			}
			existing.rawCss = css;
			existing.options = options;
			existing.scoped = null;
			existing.rules = null;
			existing.index = null;
			this.hasUncompiledSheets = true;
			this.sheetGeneration++;
			const getScoped = () => this.ensureSheetScoped(existing);
			return {
				sheetId,
				get scoped(): ScopedCSSResult {
					return getScoped();
				},
			};
		}
		return this.addStylesheet(css, options);
	}

	removeStylesheet(sheetId: number): boolean {
		const existing = this.sheets.get(sheetId);
		if (!existing) return false;
		if (existing.index !== null && existing.index.hasRules.length > 0) {
			this.totalHasRules = Math.max(
				0,
				this.totalHasRules - existing.index.hasRules.length,
			);
			const pos = this.hasRuleSheets.indexOf(existing);
			if (pos !== -1) this.hasRuleSheets.splice(pos, 1);
		}
		this.sheets.delete(sheetId);
		this.sheetGeneration++;
		return true;
	}

	getScopedStyleTexts(): string[] {
		const out: string[] = [];
		for (const entry of this.sheets.values()) {
			out.push(this.ensureSheetScoped(entry).css);
		}
		return out;
	}

	private evaluateMediaCached(media: string): boolean {
		const cached = this.mediaEvalCache.get(media);
		if (cached !== undefined) return cached;
		const res = evaluateMediaQuery(media, this.mediaEnv);
		if (this.mediaEvalCache.size < 2048) {
			this.mediaEvalCache.set(media, res);
		}
		return res;
	}

	private matchRulesInternal(
		element: VirtualElement,
		includeRelational: boolean,
	): MatchedRule[] {
		const matched: MatchedRule[] = [];
		const elId = element.id;
		const elTag = element.localName;
		const rawClass = element.getAttribute('class');
		const classList = splitClassTokens(rawClass);
		const seen = new Set<CompiledRule>();

		const checkBucket = (bucket: CompiledRule[] | undefined): void => {
			if (!bucket) return;
			for (let i = 0; i < bucket.length; i++) {
				const rule = bucket[i];
				if (seen.has(rule)) continue;
				seen.add(rule);
				if (rule.media && !this.evaluateMediaCached(rule.media)) {
					continue;
				}
				let bestSpec: Specificity | null = null;
				for (let s = 0; s < rule.parsedSelectors.length; s++) {
					const sel = rule.parsedSelectors[s];
					if (matchesComplex(element, sel)) {
						const spec = complexSpecificity(sel);
						if (!bestSpec || compareSpecificity(spec, bestSpec) > 0) {
							bestSpec = spec;
						}
					}
				}
				if (bestSpec) {
					const declarations = getCompiledRuleDeclarations(rule);
					if (declarations.length > 0) {
						matched.push({
							sheetId: rule.sheetId,
							selectorText: rule.selectorText,
							specificity: bestSpec,
							order: rule.order,
							layerOrder: rule.layerOrder,
							declarations,
						});
					}
				}
			}
		};

		for (const entry of this.sheets.values()) {
			const idx = this.ensureSheetCompiled(entry);
			if (elId) checkBucket(idx.byId.get(elId));
			if (classList) {
				for (let c = 0; c < classList.length; c++) {
					const cls = classList[c];
					if (cls) checkBucket(idx.byClass.get(cls));
				}
			}
			if (elTag) checkBucket(idx.byTag.get(elTag));
			if (idx.universal.length > 0) checkBucket(idx.universal);
			if (includeRelational && idx.hasRules.length > 0) {
				checkBucket(idx.hasRules);
			}
		}

		if (matched.length > 1) {
			let sorted = true;
			for (let i = 1; i < matched.length; i++) {
				if (compareMatchedRules(matched[i - 1], matched[i]) > 0) {
					sorted = false;
					break;
				}
			}
			if (!sorted) matched.sort(compareMatchedRules);
		}
		return matched;
	}

	getMatchedRules(element: VirtualElement): MatchedRule[] {
		return this.matchRulesInternal(element, true);
	}

	private matchHasRulesOnly(element: VirtualElement): MatchedRule[] | null {
		if (this.totalHasRules === 0) return null;
		const sheets = this.hasRuleSheets;
		if (sheets.length === 0) return null;

		const doc = element._ownerDocument;
		const domVer = doc ? doc._layoutMutationVersion : -1;
		const activeEl = doc ? doc._vdomActiveElement : null;
		if (domVer >= 0) {
			const cached = this.hasRuleCache.get(element);
			if (
				cached &&
				cached.domVer === domVer &&
				cached.sheetGen === this.sheetGeneration &&
				cached.activeEl === activeEl
			) {
				return cached.matched;
			}
		}

		const elId = element.id;
		const elTag = element.localName;
		let classList: string[] | null | undefined;
		let matched: MatchedRule[] | null = null;
		let firstMultiRule: CompiledRule | null = null;
		let seenMulti: Set<CompiledRule> | null = null;

		const checkBucket = (bucket: CompiledRule[] | undefined): void => {
			if (!bucket) return;
			for (let i = 0; i < bucket.length; i++) {
				const rule = bucket[i];
				if (rule.parsedSelectors.length > 1) {
					if (seenMulti) {
						if (seenMulti.has(rule)) continue;
						seenMulti.add(rule);
					} else if (firstMultiRule === null) {
						firstMultiRule = rule;
					} else if (firstMultiRule === rule) {
						continue;
					} else {
						seenMulti = new Set<CompiledRule>();
						seenMulti.add(firstMultiRule);
						seenMulti.add(rule);
					}
				}
				if (rule.media && !this.evaluateMediaCached(rule.media)) {
					continue;
				}
				let bestSpec: Specificity | null = null;
				for (let s = 0; s < rule.parsedSelectors.length; s++) {
					const sel = rule.parsedSelectors[s];
					if (matchesComplex(element, sel)) {
						const spec = complexSpecificity(sel);
						if (!bestSpec || compareSpecificity(spec, bestSpec) > 0) {
							bestSpec = spec;
						}
					}
				}
				if (bestSpec) {
					const declarations = getCompiledRuleDeclarations(rule);
					if (declarations.length > 0) {
						if (!matched) matched = [];
						matched.push({
							sheetId: rule.sheetId,
							selectorText: rule.selectorText,
							specificity: bestSpec,
							order: rule.order,
							layerOrder: rule.layerOrder,
							declarations,
						});
					}
				}
			}
		};

		for (let i = 0; i < sheets.length; i++) {
			const hasIdx = sheets[i].index!.hasIndex;
			if (!hasIdx) continue;
			if (elId && hasIdx.byId.size > 0) {
				checkBucket(hasIdx.byId.get(elId));
			}
			if (hasIdx.byClass.size > 0) {
				if (classList === undefined) {
					const rawClass = element.getAttribute('class');
					classList = splitClassTokens(rawClass);
				}
				if (classList) {
					for (let c = 0; c < classList.length; c++) {
						const cls = classList[c];
						if (cls) checkBucket(hasIdx.byClass.get(cls));
					}
				}
			}
			if (elTag && hasIdx.byTag.size > 0) {
				checkBucket(hasIdx.byTag.get(elTag));
			}
			if (hasIdx.universal.length > 0) {
				checkBucket(hasIdx.universal);
			}
		}
		const out = matched as MatchedRule[] | null;
		if (out && out.length > 1) {
			let sorted = true;
			for (let i = 1; i < out.length; i++) {
				if (compareMatchedRules(out[i - 1], out[i]) > 0) {
					sorted = false;
					break;
				}
			}
			if (!sorted) out.sort(compareMatchedRules);
		}
		if (domVer >= 0) {
			this.hasRuleCache.set(element, {
				domVer,
				sheetGen: this.sheetGeneration,
				activeEl,
				matched: out,
			});
		}
		return out;
	}

	private computeStyleNode(element: VirtualElement): CachedStyleNode {
		this.ensureAllSheetsCompiled();
		// Build the ancestor chain iteratively so deep trees never recurse and
		// any unexpected parent cycle terminates cleanly.
		const chain: VirtualElement[] = [];
		let cur: VirtualElement | null = element;
		let visited: Set<VirtualElement> | null = null;
		while (cur) {
			if (visited) {
				if (visited.has(cur)) break;
				visited.add(cur);
			} else if (chain.length > 128) {
				visited = new Set(chain);
				if (visited.has(cur)) break;
				visited.add(cur);
			}
			chain.push(cur);
			cur = cur.parentElement;
		}

		const sheetGen = this.sheetGeneration;
		const hasAnyHasRules = this.totalHasRules > 0;
		let parentEl: VirtualElement | null = null;
		let parentBase: CachedStyleNode | null = null;
		let parentEffective: CachedStyleNode | null = null;

		for (let i = chain.length - 1; i >= 0; i--) {
			const el = chain[i];
			const selfVer = el._ownStyleVer;
			const parentChildVer = parentEl ? parentEl._childListVer : 0;
			const ancestorsVer: number = parentBase ? parentBase.chainVer : 0;

			// Cache identity depends on parentBase (stable cached node), never on
			// an ancestor's transient :has() overlay object, so a :has() match on
			// an ancestor never forces full cascade recomputation on descendants.
			let baseNode = this.styleCache.get(el);
			if (
				!baseNode ||
				baseNode.sheetGen !== sheetGen ||
				baseNode.selfVer !== selfVer ||
				baseNode.parentChildVer !== parentChildVer ||
				baseNode.ancestorsVer !== ancestorsVer ||
				baseNode.baseParent !== parentBase
			) {
				const baseMatched = this.matchRulesInternal(el, false);
				const { inlineNormal, inlineImportant } = parseInlineStyleDecls(el);
				const { own, hasImportant } = applyCascadeRulesToMap(
					el.localName,
					baseMatched,
					inlineNormal,
					inlineImportant,
				);
				// Mix ancestor version + own version into a single 32-bit chain token.
				const chainVer =
					(((ancestorsVer * 31 + selfVer) | 0) * 31 + parentChildVer + 1) | 0;
				baseNode = hasAnyHasRules
					? {
							sheetGen,
							selfVer,
							parentChildVer,
							ancestorsVer,
							chainVer,
							own,
							parent: parentBase,
							baseParent: parentBase,
							baseMatched,
							baseHasImportant: hasImportant,
							inlineNormal,
							inlineImportant,
						}
					: {
							sheetGen,
							selfVer,
							parentChildVer,
							ancestorsVer,
							chainVer,
							own,
							parent: parentBase,
							baseParent: parentBase,
						};
				this.styleCache.set(el, baseNode);
			}

			let effectiveNode = baseNode;
			if (hasAnyHasRules) {
				const hasMatched = this.matchHasRulesOnly(el);
				if (hasMatched) {
					effectiveNode = {
						...baseNode,
						parent: parentEffective,
						own: overlayHasMatchedOwn(el.localName, baseNode, hasMatched),
					};
				} else if (parentEffective !== baseNode.parent) {
					effectiveNode = {
						...baseNode,
						parent: parentEffective,
					};
				}
			}

			parentEl = el;
			parentBase = baseNode;
			parentEffective = effectiveNode;
		}

		return parentEffective!;
	}

	getComputedStyle(element: VirtualElement): ComputedStyleResult {
		const node = this.computeStyleNode(element);
		const vwPx = this.mediaEnv.width;
		const vhPx = this.mediaEnv.height;
		const lookupRaw = (key: string): string | undefined =>
			lookupRawFromNode(node, key);
		const propLookup = { get: lookupRaw };

		let fontSizesComputed = false;
		let cachedRootFontSizePx = 16;
		let cachedNodeFontSizes: Map<CachedStyleNode, number> | null = null;

		const ensureFontSizes = (): {
			rootPx: number;
			selfPx: number;
			byNode: Map<CachedStyleNode, number>;
		} => {
			if (fontSizesComputed && cachedNodeFontSizes) {
				return {
					rootPx: cachedRootFontSizePx,
					selfPx: cachedNodeFontSizes.get(node) ?? 16,
					byNode: cachedNodeFontSizes,
				};
			}
			const chain: CachedStyleNode[] = [];
			let cur: CachedStyleNode | null = node;
			while (cur) {
				chain.push(cur);
				cur = cur.parent;
			}
			const byNode = new Map<CachedStyleNode, number>();
			let rootPx = 16;
			let parentPx = 16;
			for (let i = chain.length - 1; i >= 0; i--) {
				const n = chain[i];
				let rawFs = n.own.get('font-size');
				if (rawFs === undefined) {
					const rawFont = n.own.get('font');
					if (rawFont !== undefined) {
						const resolvedFont = hasVarFunction(rawFont)
							? resolveVarFunctions(rawFont, {
									get: (k) => lookupRawFromNode(n, k),
								})
							: rawFont;
						rawFs = extractFontSizeFromShorthand(resolvedFont) ?? undefined;
					}
				} else if (hasVarFunction(rawFs)) {
					rawFs = resolveVarFunctions(rawFs, {
						get: (k) => lookupRawFromNode(n, k),
					});
				}
				let curPx = parentPx;
				if (rawFs !== undefined) {
					const resolved = resolveFontSizePxAtNode(
						rawFs,
						parentPx,
						rootPx,
						vwPx,
						vhPx,
					);
					if (resolved !== null && resolved >= 0) {
						curPx = resolved;
					}
				}
				if (i === chain.length - 1) {
					rootPx = curPx;
				}
				byNode.set(n, curPx);
				parentPx = curPx;
			}
			cachedRootFontSizePx = rootPx;
			cachedNodeFontSizes = byNode;
			fontSizesComputed = true;
			return {
				rootPx,
				selfPx: byNode.get(node) ?? 16,
				byNode,
			};
		};

		const computeLineHeight = (): string => {
			let declaringNode: CachedStyleNode | null = node;
			let rawLh: string | undefined;
			while (declaringNode) {
				const direct = declaringNode.own.get('line-height');
				if (direct !== undefined) {
					rawLh = direct;
					break;
				}
				const rawFont = declaringNode.own.get('font');
				if (rawFont !== undefined) {
					const resolvedFont = hasVarFunction(rawFont)
						? resolveVarFunctions(rawFont, {
								get: (k) => lookupRawFromNode(declaringNode!, k),
							})
						: rawFont;
					const fromFont = extractLineHeightFromFontShorthand(resolvedFont);
					if (fromFont !== null) {
						rawLh = fromFont;
						break;
					}
				}
				declaringNode = declaringNode.parent;
			}
			if (rawLh === undefined || !declaringNode) {
				return 'normal';
			}
			const resolvedRaw = hasVarFunction(rawLh)
				? resolveVarFunctions(rawLh, {
						get: (k) => lookupRawFromNode(declaringNode!, k),
					})
				: rawLh;
			const trimmed = resolvedRaw.trim();
			const trimLen = trimmed.length;
			if (trimLen === 0) {
				return 'normal';
			}
			if (trimLen >= 5 && trimLen <= 7) {
				const fc = trimmed.charCodeAt(0) | 32;
				if (fc === 110 || fc === 105 || fc === 117 || fc === 114) {
					const kw = trimmed.toLowerCase();
					if (
						kw === 'normal' ||
						kw === 'initial' ||
						kw === 'unset' ||
						kw === 'revert'
					) {
						return 'normal';
					}
				}
			}
			const lower = trimmed.toLowerCase();
			const { rootPx, selfPx, byNode } = ensureFontSizes();
			// Unitless number inherits as a multiplier and resolves against this
			// element's own computed font-size.
			const lowerLen = lower.length;
			let isPlainNum = lowerLen > 0;
			let ni = 0;
			let sign = 1;
			if (isPlainNum) {
				const c0 = lower.charCodeAt(0);
				if (c0 === 43) {
					ni = 1;
					if (ni >= lowerLen) isPlainNum = false;
				} else if (c0 === 45) {
					sign = -1;
					ni = 1;
					if (ni >= lowerLen) isPlainNum = false;
				}
			}
			let seenDot = false;
			let seenDigit = false;
			let intVal = 0;
			let fracVal = 0;
			let fracScale = 1;
			let digits = 0;
			for (; isPlainNum && ni < lowerLen; ni++) {
				const c = lower.charCodeAt(ni);
				if (c >= 48 && c <= 57) {
					seenDigit = true;
					if (digits < 15) {
						if (seenDot) {
							fracVal = fracVal * 10 + (c - 48);
							fracScale *= 10;
						} else {
							intVal = intVal * 10 + (c - 48);
						}
					}
					digits++;
				} else if (c === 46 && !seenDot) seenDot = true;
				else isPlainNum = false;
			}
			if (isPlainNum && seenDigit && lower.charCodeAt(lowerLen - 1) !== 46) {
				const factor =
					digits <= 15
						? sign * (seenDot ? intVal + fracVal / fracScale : intVal)
						: Number.parseFloat(lower);
				if (Number.isFinite(factor) && factor >= 0) {
					return formatComputedPx(factor * selfPx);
				}
			}
			// Lengths, percentages, and calc() resolve in the declaring element's
			// font-size context and inherit as a computed px length.
			const declFontPx = byNode.get(declaringNode) ?? selfPx;
			const px = parseComputedLengthPx(lower, {
				rootPx,
				emPx: declFontPx,
				pctBasePx: declFontPx,
				vwPx,
				vhPx,
			});
			if (px !== null && px >= 0) {
				return formatComputedPx(px);
			}
			return trimmed;
		};

		const serializeComputedTransform = (rawValue: string): string => {
			if (
				rawValue === '' ||
				rawValue === 'none' ||
				rawValue === 'initial' ||
				rawValue === 'unset'
			) {
				return 'none';
			}
			const trimmed = rawValue.trim();
			if (
				!trimmed ||
				trimmed === 'none' ||
				trimmed === 'initial' ||
				trimmed === 'unset'
			) {
				return 'none';
			}
			const tLen = trimmed.length;
			if (tLen >= 8 && trimmed.charCodeAt(tLen - 1) === 41) {
				if (trimmed.startsWith('matrix(') && trimmed.indexOf('(', 7) < 0) {
					return trimmed;
				}
				if (trimmed.startsWith('matrix3d(') && trimmed.indexOf('(', 9) < 0) {
					return trimmed;
				}
			}
			const lower = trimmed.toLowerCase();
			if (lower === 'none' || lower === 'initial' || lower === 'unset') {
				return 'none';
			}
			// Fast path when already a serialized matrix()/matrix3d().
			if (lower.charCodeAt(lower.length - 1) === 41) {
				if (lower.startsWith('matrix(') && lower.indexOf('(', 7) < 0) {
					return trimmed;
				}
				if (lower.startsWith('matrix3d(') && lower.indexOf('(', 9) < 0) {
					return trimmed;
				}
			}
			const { rootPx, selfPx } = ensureFontSizes();
			const geom = element.isConnected
				? element.ownerDocument?._readGeometry(element.nodeId)
				: null;
			const w =
				geom && typeof geom.width === 'number' && Number.isFinite(geom.width)
					? geom.width
					: 0;
			const h =
				geom && typeof geom.height === 'number' && Number.isFinite(geom.height)
					? geom.height
					: 0;
			const fmtNum = (n: number): string => {
				if (!Number.isFinite(n) || Math.abs(n) < 1e-9) return '0';
				return String(Math.round(n * 1e6) / 1e6);
			};
			const parseLen = (tok: string, pctBase: number): number => {
				const t = tok.trim();
				if (!t || t === '0' || t === '0px') return 0;
				const num = parseComputedLengthPx(t, {
					rootPx,
					emPx: selfPx,
					pctBasePx: pctBase,
					vwPx,
					vhPx,
				});
				if (num !== null && Number.isFinite(num)) return num;
				const f = Number.parseFloat(t);
				return Number.isFinite(f) ? f : 0;
			};
			const parseAngle = (tok: string): number => {
				const n = Number.parseFloat(tok);
				if (!Number.isFinite(n)) return 0;
				let end = tok.length;
				while (end > 0 && isCssWsAt(tok, end - 1)) end--;
				if (end >= 3) {
					const c1 = tok.charCodeAt(end - 1) | 32;
					const c2 = tok.charCodeAt(end - 2) | 32;
					const c3 = tok.charCodeAt(end - 3) | 32;
					if (c3 === 114 && c2 === 97 && c1 === 100) {
						if (end >= 4 && (tok.charCodeAt(end - 4) | 32) === 103) {
							return (n * Math.PI) / 200;
						}
						return n;
					}
					if (
						end >= 4 &&
						(tok.charCodeAt(end - 4) | 32) === 116 &&
						c3 === 117 &&
						c2 === 114 &&
						c1 === 110
					) {
						return n * Math.PI * 2;
					}
				}
				return (n * Math.PI) / 180;
			};
			const parseNum = (tok: string, fallback: number): number => {
				const n = Number.parseFloat(tok);
				return Number.isFinite(n) ? n : fallback;
			};
			const mul4 = (a: number[], b: number[]): number[] => {
				const out = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
				for (let col = 0; col < 4; col++) {
					for (let row = 0; row < 4; row++) {
						out[col * 4 + row] =
							a[0 * 4 + row] * b[col * 4 + 0] +
							a[1 * 4 + row] * b[col * 4 + 1] +
							a[2 * 4 + row] * b[col * 4 + 2] +
							a[3 * 4 + row] * b[col * 4 + 3];
					}
				}
				return out;
			};
			// Column-major 4x4 identity matrix.
			let m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
			let pos = 0;
			let applied = 0;
			while (pos < trimmed.length) {
				while (pos < trimmed.length && isCssWsAt(trimmed, pos)) pos++;
				if (pos >= trimmed.length) break;
				const open = trimmed.indexOf('(', pos);
				if (open < 0) return 'none';
				let nameEnd = open;
				while (nameEnd > pos && isCssWsAt(trimmed, nameEnd - 1)) nameEnd--;
				const nameLen = nameEnd - pos;
				let name = '';
				if (nameLen >= 5) {
					const n0 = trimmed.charCodeAt(pos) | 32;
					if (
						n0 === 116 &&
						nameLen >= 9 &&
						(trimmed.charCodeAt(pos + 1) | 32) === 114 &&
						(trimmed.charCodeAt(pos + 2) | 32) === 97 &&
						(trimmed.charCodeAt(pos + 3) | 32) === 110 &&
						(trimmed.charCodeAt(pos + 4) | 32) === 115 &&
						(trimmed.charCodeAt(pos + 5) | 32) === 108 &&
						(trimmed.charCodeAt(pos + 6) | 32) === 97 &&
						(trimmed.charCodeAt(pos + 7) | 32) === 116 &&
						(trimmed.charCodeAt(pos + 8) | 32) === 101
					) {
						if (nameLen === 9) name = 'translate';
						else if (nameLen === 10) {
							const last = trimmed.charCodeAt(pos + 9) | 32;
							if (last === 120) name = 'translatex';
							else if (last === 121) name = 'translatey';
							else if (last === 122) name = 'translatez';
						} else if (
							nameLen === 11 &&
							trimmed.charCodeAt(pos + 9) === 51 &&
							(trimmed.charCodeAt(pos + 10) | 32) === 100
						) {
							name = 'translate3d';
						}
					} else if (
						n0 === 115 &&
						(trimmed.charCodeAt(pos + 1) | 32) === 99 &&
						(trimmed.charCodeAt(pos + 2) | 32) === 97 &&
						(trimmed.charCodeAt(pos + 3) | 32) === 108 &&
						(trimmed.charCodeAt(pos + 4) | 32) === 101
					) {
						if (nameLen === 5) name = 'scale';
						else if (nameLen === 6) {
							const last = trimmed.charCodeAt(pos + 5) | 32;
							if (last === 120) name = 'scalex';
							else if (last === 121) name = 'scaley';
							else if (last === 122) name = 'scalez';
						} else if (
							nameLen === 7 &&
							trimmed.charCodeAt(pos + 5) === 51 &&
							(trimmed.charCodeAt(pos + 6) | 32) === 100
						) {
							name = 'scale3d';
						}
					} else if (
						n0 === 114 &&
						(nameLen === 6 || nameLen === 7) &&
						(trimmed.charCodeAt(pos + 1) | 32) === 111 &&
						(trimmed.charCodeAt(pos + 2) | 32) === 116 &&
						(trimmed.charCodeAt(pos + 3) | 32) === 97 &&
						(trimmed.charCodeAt(pos + 4) | 32) === 116 &&
						(trimmed.charCodeAt(pos + 5) | 32) === 101
					) {
						if (nameLen === 6) name = 'rotate';
						else if ((trimmed.charCodeAt(pos + 6) | 32) === 122)
							name = 'rotatez';
					}
				}
				if (!name) name = trimmed.slice(pos, nameEnd).toLowerCase();
				let depth = 1;
				let close = open + 1;
				while (close < trimmed.length && depth > 0) {
					const ch = trimmed.charCodeAt(close);
					if (ch === 40) depth++;
					else if (ch === 41) depth--;
					close++;
				}
				if (depth !== 0) return 'none';
				const argStr = trimmed.slice(open + 1, close - 1).trim();
				pos = close;
				if (!argStr) continue;
				let args: string[];
				if (argStr.indexOf(',') === -1) {
					args = [argStr];
				} else {
					args = [];
					let aDepth = 0;
					let aStart = 0;
					for (let i = 0; i < argStr.length; i++) {
						const ch = argStr.charCodeAt(i);
						if (ch === 40) aDepth++;
						else if (ch === 41 && aDepth > 0) aDepth--;
						else if (ch === 44 && aDepth === 0) {
							args.push(argStr.slice(aStart, i).trim());
							aStart = i + 1;
						}
					}
					const tail = argStr.slice(aStart).trim();
					if (tail) args.push(tail);
					if (args.length === 0) continue;
				}

				let next: number[];
				if (name === 'translate') {
					const tx = parseLen(args[0], w);
					const ty = args.length > 1 ? parseLen(args[1], h) : 0;
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1];
				} else if (name === 'translatex') {
					const tx = parseLen(args[0], w);
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, 0, 0, 1];
				} else if (name === 'translatey') {
					const ty = parseLen(args[0], h);
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, ty, 0, 1];
				} else if (name === 'translatez') {
					const tz = parseLen(args[0], 0);
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, tz, 1];
				} else if (name === 'translate3d') {
					const tx = parseLen(args[0], w);
					const ty = args.length > 1 ? parseLen(args[1], h) : 0;
					const tz = args.length > 2 ? parseLen(args[2], 0) : 0;
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
				} else if (name === 'scale') {
					const sx = parseNum(args[0], 1);
					const sy = args.length > 1 ? parseNum(args[1], sx) : sx;
					next = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'scalex') {
					const sx = parseNum(args[0], 1);
					next = [sx, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'scaley') {
					const sy = parseNum(args[0], 1);
					next = [1, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'scalez') {
					const sz = parseNum(args[0], 1);
					next = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
				} else if (name === 'scale3d') {
					const sx = parseNum(args[0], 1);
					const sy = args.length > 1 ? parseNum(args[1], 1) : 1;
					const sz = args.length > 2 ? parseNum(args[2], 1) : 1;
					next = [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
				} else if (name === 'rotate' || name === 'rotatez') {
					const a = parseAngle(args[0]);
					const c = Math.cos(a);
					const s = Math.sin(a);
					next = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'skew') {
					const tx = Math.tan(parseAngle(args[0]));
					const ty = args.length > 1 ? Math.tan(parseAngle(args[1])) : 0;
					next = [1, ty, 0, 0, tx, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'skewx') {
					const tx = Math.tan(parseAngle(args[0]));
					next = [1, 0, 0, 0, tx, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'skewy') {
					const ty = Math.tan(parseAngle(args[0]));
					next = [1, ty, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
				} else if (name === 'matrix' && args.length === 6) {
					next = [
						parseNum(args[0], 0),
						parseNum(args[1], 0),
						0,
						0,
						parseNum(args[2], 0),
						parseNum(args[3], 0),
						0,
						0,
						0,
						0,
						1,
						0,
						parseNum(args[4], 0),
						parseNum(args[5], 0),
						0,
						1,
					];
				} else if (name === 'matrix3d' && args.length === 16) {
					next = [
						parseNum(args[0], 0),
						parseNum(args[1], 0),
						parseNum(args[2], 0),
						parseNum(args[3], 0),
						parseNum(args[4], 0),
						parseNum(args[5], 0),
						parseNum(args[6], 0),
						parseNum(args[7], 0),
						parseNum(args[8], 0),
						parseNum(args[9], 0),
						parseNum(args[10], 0),
						parseNum(args[11], 0),
						parseNum(args[12], 0),
						parseNum(args[13], 0),
						parseNum(args[14], 0),
						parseNum(args[15], 0),
					];
				} else {
					// Unsupported transform function (e.g. rotate3d/perspective): serialize safe 2D matrix so matrix() callers do not throw.
					continue;
				}
				m = mul4(m, next);
				applied++;
			}
			if (applied === 0) return 'none';
			const is3d =
				Math.abs(m[2]) > 1e-9 ||
				Math.abs(m[3]) > 1e-9 ||
				Math.abs(m[6]) > 1e-9 ||
				Math.abs(m[7]) > 1e-9 ||
				Math.abs(m[8]) > 1e-9 ||
				Math.abs(m[9]) > 1e-9 ||
				Math.abs(m[10] - 1) > 1e-9 ||
				Math.abs(m[11]) > 1e-9 ||
				Math.abs(m[14]) > 1e-9 ||
				Math.abs(m[15] - 1) > 1e-9;
			if (is3d) {
				return `matrix3d(${fmtNum(m[0])}, ${fmtNum(m[1])}, ${fmtNum(m[2])}, ${fmtNum(m[3])}, ${fmtNum(m[4])}, ${fmtNum(m[5])}, ${fmtNum(m[6])}, ${fmtNum(m[7])}, ${fmtNum(m[8])}, ${fmtNum(m[9])}, ${fmtNum(m[10])}, ${fmtNum(m[11])}, ${fmtNum(m[12])}, ${fmtNum(m[13])}, ${fmtNum(m[14])}, ${fmtNum(m[15])})`;
			}
			return `matrix(${fmtNum(m[0])}, ${fmtNum(m[1])}, ${fmtNum(m[4])}, ${fmtNum(m[5])}, ${fmtNum(m[12])}, ${fmtNum(m[13])})`;
		};

		const resolveComputedProperty = (key: string, value: string): string => {
			if (key === 'font-size') {
				return formatComputedPx(ensureFontSizes().selfPx);
			}
			if (key === 'line-height') {
				return computeLineHeight();
			}
			if (key === 'transform') {
				return serializeComputedTransform(value);
			}
			if (COMPUTED_LENGTH_PROPERTIES.has(key)) {
				const vLen = value.length;
				if (
					vLen === 0 ||
					value === '0' ||
					value === 'auto' ||
					value === 'none'
				) {
					return value;
				}
				const vLast = value.charCodeAt(vLen - 1);
				if (
					(vLast === 37 ||
						(vLen >= 3 &&
							value.charCodeAt(vLen - 2) === 112 &&
							vLast === 120)) &&
					value.indexOf('(') === -1
				) {
					return value;
				}
				const trimmed = value.trim();
				const lower = trimmed.toLowerCase();
				const lowerLen = lower.length;
				const lastChar = lowerLen > 0 ? lower.charCodeAt(lowerLen - 1) : 0;
				const prevChar = lowerLen > 1 ? lower.charCodeAt(lowerLen - 2) : 0;
				const hasAbsUnit =
					lastChar === 113 ||
					(prevChar === 112 && (lastChar === 116 || lastChar === 99)) ||
					(prevChar === 105 && lastChar === 110) ||
					((prevChar === 99 || prevChar === 109) && lastChar === 109);
				const f0 = lowerLen > 0 ? lower.charCodeAt(0) : 0;
				if (
					hasAbsUnit ||
					lower.includes('em') ||
					(f0 === 99 &&
						(lower.startsWith('calc(') || lower.startsWith('clamp('))) ||
					(f0 === 109 && (lower.startsWith('min(') || lower.startsWith('max(')))
				) {
					const { rootPx, selfPx } = ensureFontSizes();
					const px = parseComputedLengthPx(lower, {
						rootPx,
						emPx: selfPx,
						pctBasePx: null,
						vwPx: null,
						vhPx: null,
					});
					if (px !== null) {
						return formatComputedPx(px);
					}
				}
			}
			return value;
		};

		const resolveUsedBoxDimension = (
			axis: 'width' | 'height',
		): string | null => {
			if (!element.isConnected) return null;
			const rawDisplay = lookupRaw('display');
			const resolvedDisplay =
				rawDisplay === undefined
					? getDefaultDisplay(element.localName)
					: hasVarFunction(rawDisplay)
						? resolveVarFunctions(rawDisplay, propLookup)
						: rawDisplay;
			if (
				resolvedDisplay === 'none' ||
				resolvedDisplay === 'inline' ||
				resolvedDisplay === 'contents'
			) {
				return null;
			}
			if (
				resolvedDisplay !== 'block' &&
				resolvedDisplay !== 'flex' &&
				resolvedDisplay !== 'grid' &&
				resolvedDisplay !== 'inline-block' &&
				resolvedDisplay !== 'inline-flex' &&
				resolvedDisplay !== 'inline-grid' &&
				resolvedDisplay !== 'table' &&
				resolvedDisplay !== 'table-cell' &&
				resolvedDisplay !== 'list-item' &&
				resolvedDisplay !== 'flow-root'
			) {
				let s = 0;
				let e = resolvedDisplay.length;
				let nonAscii = false;
				while (s < e) {
					const c = resolvedDisplay.charCodeAt(s);
					if (c === 32 || (c >= 9 && c <= 13)) s++;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				while (e > s) {
					const c = resolvedDisplay.charCodeAt(e - 1);
					if (c === 32 || (c >= 9 && c <= 13)) e--;
					else {
						if (c >= 128) nonAscii = true;
						break;
					}
				}
				const span = e - s;
				if (nonAscii) {
					const displayLower = resolvedDisplay.trim().toLowerCase();
					if (
						displayLower === 'none' ||
						displayLower === 'inline' ||
						displayLower === 'contents'
					) {
						return null;
					}
				} else if (span === 4) {
					if (
						(resolvedDisplay.charCodeAt(s) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 1) | 32) === 111 &&
						(resolvedDisplay.charCodeAt(s + 2) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 3) | 32) === 101
					) {
						return null;
					}
				} else if (span === 6) {
					if (
						(resolvedDisplay.charCodeAt(s) | 32) === 105 &&
						(resolvedDisplay.charCodeAt(s + 1) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 2) | 32) === 108 &&
						(resolvedDisplay.charCodeAt(s + 3) | 32) === 105 &&
						(resolvedDisplay.charCodeAt(s + 4) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 5) | 32) === 101
					) {
						return null;
					}
				} else if (span === 8) {
					if (
						(resolvedDisplay.charCodeAt(s) | 32) === 99 &&
						(resolvedDisplay.charCodeAt(s + 1) | 32) === 111 &&
						(resolvedDisplay.charCodeAt(s + 2) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 3) | 32) === 116 &&
						(resolvedDisplay.charCodeAt(s + 4) | 32) === 101 &&
						(resolvedDisplay.charCodeAt(s + 5) | 32) === 110 &&
						(resolvedDisplay.charCodeAt(s + 6) | 32) === 116 &&
						(resolvedDisplay.charCodeAt(s + 7) | 32) === 115
					) {
						return null;
					}
				}
			}
			const geom = element.ownerDocument?._readGeometry(element.nodeId);
			if (!geom) return null;
			const borderBox = axis === 'width' ? geom.width : geom.height;
			if (
				typeof borderBox !== 'number' ||
				!Number.isFinite(borderBox) ||
				borderBox <= 0
			) {
				return null;
			}
			const rawBoxSizing = lookupRaw('box-sizing');
			if (rawBoxSizing !== undefined && rawBoxSizing !== 'content-box') {
				const resolvedBoxSizing = hasVarFunction(rawBoxSizing)
					? resolveVarFunctions(rawBoxSizing, propLookup)
					: rawBoxSizing;
				let isBorderBox = resolvedBoxSizing === 'border-box';
				if (
					!isBorderBox &&
					resolvedBoxSizing.length >= 10 &&
					resolvedBoxSizing !== 'content-box'
				) {
					let bs = 0;
					let be = resolvedBoxSizing.length;
					let nonAscii = false;
					while (bs < be) {
						const c = resolvedBoxSizing.charCodeAt(bs);
						if (c > 127) {
							nonAscii = true;
							break;
						}
						if (c > 32) break;
						bs++;
					}
					if (!nonAscii) {
						while (be > bs) {
							const c = resolvedBoxSizing.charCodeAt(be - 1);
							if (c > 127) {
								nonAscii = true;
								break;
							}
							if (c > 32) break;
							be--;
						}
					}
					if (nonAscii) {
						isBorderBox =
							resolvedBoxSizing.trim().toLowerCase() === 'border-box';
					} else if (be - bs === 10) {
						isBorderBox =
							(resolvedBoxSizing.charCodeAt(bs) | 32) === 98 &&
							(resolvedBoxSizing.charCodeAt(bs + 1) | 32) === 111 &&
							(resolvedBoxSizing.charCodeAt(bs + 2) | 32) === 114 &&
							(resolvedBoxSizing.charCodeAt(bs + 3) | 32) === 100 &&
							(resolvedBoxSizing.charCodeAt(bs + 4) | 32) === 101 &&
							(resolvedBoxSizing.charCodeAt(bs + 5) | 32) === 114 &&
							resolvedBoxSizing.charCodeAt(bs + 6) === 45 &&
							(resolvedBoxSizing.charCodeAt(bs + 7) | 32) === 98 &&
							(resolvedBoxSizing.charCodeAt(bs + 8) | 32) === 111 &&
							(resolvedBoxSizing.charCodeAt(bs + 9) | 32) === 120;
					}
				}
				if (isBorderBox) {
					return formatComputedPx(borderBox);
				}
			}
			const resolveLenTokenPx = (
				propName: string,
				rawToken: string,
			): number => {
				const resolvedToken = hasVarFunction(rawToken)
					? resolveVarFunctions(rawToken, propLookup)
					: rawToken;
				const computedToken = resolveComputedProperty(propName, resolvedToken);
				const num = Number.parseFloat(computedToken);
				return Number.isFinite(num) && num > 0 ? num : 0;
			};
			const splitBoxShorthandTokens = (shorthand: string): string[] => {
				const out: string[] = [];
				let depth = 0;
				let quote = 0;
				let start = -1;
				for (let i = 0; i < shorthand.length; i++) {
					const ch = shorthand.charCodeAt(i);
					if (quote !== 0) {
						if (ch === 92 && i + 1 < shorthand.length) {
							i++;
							continue;
						}
						if (ch === quote) quote = 0;
						continue;
					}
					if (ch === 34 || ch === 39) {
						if (start < 0) start = i;
						quote = ch;
						continue;
					}
					if (ch === 40) {
						if (start < 0) start = i;
						depth++;
						continue;
					}
					if (ch === 41) {
						if (depth > 0) depth--;
						continue;
					}
					if (depth === 0 && isCssSpaceCode(ch)) {
						if (start >= 0) {
							out.push(shorthand.slice(start, i));
							start = -1;
						}
						continue;
					}
					if (start < 0) start = i;
				}
				if (start >= 0) out.push(shorthand.slice(start));
				return out;
			};
			const pickBoxSideToken = (
				shorthand: string,
				side: 'top' | 'right' | 'bottom' | 'left',
			): string | null => {
				const parts = splitBoxShorthandTokens(shorthand);
				if (parts.length === 0) return null;
				if (parts.length === 1) return parts[0];
				if (parts.length === 2) {
					return side === 'top' || side === 'bottom' ? parts[0] : parts[1];
				}
				if (parts.length === 3) {
					if (side === 'top') return parts[0];
					if (side === 'bottom') return parts[2];
					return parts[1];
				}
				if (side === 'top') return parts[0];
				if (side === 'right') return parts[1];
				if (side === 'bottom') return parts[2];
				return parts[3];
			};
			const readPaddingSidePx = (
				side: 'top' | 'right' | 'bottom' | 'left',
			): number => {
				const prop = `padding-${side}`;
				const rawLong = lookupRaw(prop);
				if (rawLong !== undefined) return resolveLenTokenPx(prop, rawLong);
				const rawShort = lookupRaw('padding');
				if (rawShort !== undefined) {
					const resolvedShort = hasVarFunction(rawShort)
						? resolveVarFunctions(rawShort, propLookup)
						: rawShort;
					const tok = pickBoxSideToken(resolvedShort, side);
					if (tok) return resolveLenTokenPx(prop, tok);
				}
				return 0;
			};
			const readBorderSidePx = (
				side: 'top' | 'right' | 'bottom' | 'left',
			): number => {
				const prop = `border-${side}-width`;
				const rawLong = lookupRaw(prop);
				if (rawLong !== undefined) return resolveLenTokenPx(prop, rawLong);
				const extractBorderWidth = (raw: string): number => {
					const resolved = hasVarFunction(raw)
						? resolveVarFunctions(raw, propLookup)
						: raw;
					if (
						resolved === '0' ||
						resolved === 'none' ||
						resolved === 'hidden'
					) {
						return 0;
					}
					const lower = resolved.trim().toLowerCase();
					if (lower === 'none' || lower === 'hidden' || lower === '0') return 0;
					const isAbsLengthToken = (s: string): boolean => {
						const len = s.length;
						if (len === 0) return false;
						let i = 0;
						const c0 = s.charCodeAt(0);
						if (c0 === 43 || c0 === 45) {
							i = 1;
							if (i >= len) return false;
						}
						const intStart = i;
						while (i < len) {
							const c = s.charCodeAt(i);
							if (c >= 48 && c <= 57) i++;
							else break;
						}
						const hasInt = i > intStart;
						if (i < len && s.charCodeAt(i) === 46) {
							i++;
							const fracStart = i;
							while (i < len) {
								const c = s.charCodeAt(i);
								if (c >= 48 && c <= 57) i++;
								else break;
							}
							if (i === fracStart) return false;
						} else if (!hasInt) {
							return false;
						}
						const rem = len - i;
						if (rem === 1) return s.charCodeAt(i) === 113;
						if (rem === 2) {
							const u0 = s.charCodeAt(i);
							const u1 = s.charCodeAt(i + 1);
							return (
								(u0 === 112 && (u1 === 120 || u1 === 116 || u1 === 99)) ||
								(u0 === 101 && u1 === 109) ||
								(u0 === 105 && u1 === 110) ||
								(u0 === 99 && u1 === 109) ||
								(u0 === 109 && u1 === 109)
							);
						}
						if (rem === 3) {
							return (
								s.charCodeAt(i) === 114 &&
								s.charCodeAt(i + 1) === 101 &&
								s.charCodeAt(i + 2) === 109
							);
						}
						return false;
					};
					for (const tok of splitBoxShorthandTokens(resolved)) {
						const tLen = tok.length;
						if (tLen === 4) {
							if (
								tok === 'thin' ||
								((tok.charCodeAt(0) | 32) === 116 &&
									(tok.charCodeAt(1) | 32) === 104 &&
									(tok.charCodeAt(2) | 32) === 105 &&
									(tok.charCodeAt(3) | 32) === 110)
							)
								return 1;
						} else if (tLen === 6) {
							if (
								tok === 'medium' ||
								((tok.charCodeAt(0) | 32) === 109 &&
									(tok.charCodeAt(1) | 32) === 101 &&
									(tok.charCodeAt(2) | 32) === 100 &&
									(tok.charCodeAt(3) | 32) === 105 &&
									(tok.charCodeAt(4) | 32) === 117 &&
									(tok.charCodeAt(5) | 32) === 109)
							)
								return 3;
						} else if (tLen === 5) {
							if (
								tok === 'thick' ||
								((tok.charCodeAt(0) | 32) === 116 &&
									(tok.charCodeAt(1) | 32) === 104 &&
									(tok.charCodeAt(2) | 32) === 105 &&
									(tok.charCodeAt(3) | 32) === 99 &&
									(tok.charCodeAt(4) | 32) === 107)
							)
								return 5;
						}
						const tc0 = tok.charCodeAt(0);
						if ((tc0 >= 48 && tc0 <= 57) || tc0 === 46) {
							if (isAbsLengthToken(tok)) return resolveLenTokenPx(prop, tok);
						}
						const t = tok.toLowerCase();
						if (t.startsWith('calc(') || isAbsLengthToken(t)) {
							return resolveLenTokenPx(prop, tok);
						}
					}
					return 0;
				};
				const rawSide = lookupRaw(`border-${side}`);
				if (rawSide !== undefined) return extractBorderWidth(rawSide);
				const rawBw = lookupRaw('border-width');
				if (rawBw !== undefined) {
					const resolvedBw = hasVarFunction(rawBw)
						? resolveVarFunctions(rawBw, propLookup)
						: rawBw;
					const tok = pickBoxSideToken(resolvedBw, side);
					if (tok) return extractBorderWidth(tok);
				}
				const rawBorder = lookupRaw('border');
				if (rawBorder !== undefined) return extractBorderWidth(rawBorder);
				return 0;
			};
			const trim =
				axis === 'width'
					? readPaddingSidePx('left') +
						readPaddingSidePx('right') +
						readBorderSidePx('left') +
						readBorderSidePx('right')
					: readPaddingSidePx('top') +
						readPaddingSidePx('bottom') +
						readBorderSidePx('top') +
						readBorderSidePx('bottom');
			return formatComputedPx(Math.max(0, borderBox - trim));
		};

		const resolveUncompiled = (prop: string) =>
			this.resolveUncompiledCustomProp(element, prop);
		return {
			getPropertyValue(property: string): string {
				const key = property.startsWith('--')
					? property
					: property.toLowerCase();
				if (key === 'font-size') {
					return formatComputedPx(ensureFontSizes().selfPx);
				}
				if (key === 'line-height') {
					return computeLineHeight();
				}
				let raw = lookupRaw(key);
				if (raw === undefined && key.startsWith('--')) {
					raw = resolveUncompiled(key);
				}
				if (raw === undefined) {
					if (key === 'display') return getDefaultDisplay(element.localName);
					if (key === 'width' || key === 'height') {
						const used = resolveUsedBoxDimension(key);
						if (used !== null) return used;
					}
					return CSS_INITIAL_VALUES[key] ?? '';
				}
				const resolved = hasVarFunction(raw)
					? resolveVarFunctions(raw, propLookup)
					: raw;
				if (
					(key === 'width' || key === 'height') &&
					resolved.length >= 4 &&
					(resolved === 'auto' ||
						(() => {
							let s = 0;
							let e = resolved.length;
							while (s < e && resolved.charCodeAt(s) <= 32) s++;
							while (e > s && resolved.charCodeAt(e - 1) <= 32) e--;
							return (
								e - s === 4 &&
								(resolved.charCodeAt(s) | 32) === 97 &&
								(resolved.charCodeAt(s + 1) | 32) === 117 &&
								(resolved.charCodeAt(s + 2) | 32) === 116 &&
								(resolved.charCodeAt(s + 3) | 32) === 111
							);
						})())
				) {
					const used = resolveUsedBoxDimension(key);
					if (used !== null) return used;
				}
				return resolveComputedProperty(key, resolved);
			},
			toObject(): Record<string, string> {
				const chain: CachedStyleNode[] = [];
				let cur: CachedStyleNode | null = node;
				while (cur) {
					chain.push(cur);
					cur = cur.parent;
				}
				const merged = new Map<string, string>();
				for (let i = chain.length - 1; i >= 0; i--) {
					const own = chain[i].own;
					if (i === 0) {
						for (const [k, v] of own) {
							merged.set(k, v);
						}
					} else {
						for (const [k, v] of own) {
							if (k.startsWith('--') || isInheritedProperty(k)) {
								merged.set(k, v);
							}
						}
					}
				}
				const obj: Record<string, string> = Object.create(null);
				for (const [k, v] of merged) {
					const resolved = hasVarFunction(v)
						? resolveVarFunctions(v, merged)
						: v;
					obj[k] = resolveComputedProperty(k, resolved);
				}
				return obj;
			},
		};
	}

	clear(): void {
		this.sheets.clear();
		this.mediaEvalCache.clear();
		this.hasUncompiledSheets = false;
		this.totalHasRules = 0;
		this.hasRuleSheets.length = 0;
		this.sheetGeneration++;
	}
}
