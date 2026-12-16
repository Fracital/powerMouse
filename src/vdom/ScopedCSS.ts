// CSS parser, strict per-viewport scoper, and offline cascade/computed style
// engine for Stomp VirtualDOM and <stomp-viewport>.

import {
	complexSpecificity,
	matchesComplex,
	parseSelectorList,
	type ComplexSelector,
	type Specificity,
} from './SelectorEngine';
import type { VirtualElement } from './VirtualDOM';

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
	/** Custom class name replacing `html` type selectors (default `'stomp-html'`). */
	htmlClass?: string;
	/** Custom class name replacing `body` type selectors (default `'stomp-body'`). */
	bodyClass?: string;
	/** Shared per-viewport `@keyframes` map across stylesheets. */
	sharedKeyframes?: Map<string, string>;
	/** Shared per-viewport `@font-face` map across stylesheets. */
	sharedFonts?: Map<string, string>;
	/** Namespace `--foo` custom properties to `--stomp-<safeId>-foo` (default `false`). */
	namespaceCustomProps?: boolean;
	/** Remap viewport units (`vw`/`vh`/`vmin`/`vmax`/`dvw`/`dvh`) to container query units (default `false`). */
	scopeViewportUnits?: boolean;
	/** Optional URL resolver used specifically for `@font-face` declarations (defaults to `resolveUrl`). */
	resolveFontUrl?: (rawUrl: string, baseUrl?: string) => string;
	/** Omit `@font-face` rules from `css` (still returned in `fontFacesCss`) for ShadowRoot hoisting (default `false`). */
	hoistFontFaces?: boolean;
	/** Omit `@property` rules from `css` (still returned in `propertiesCss`) for ShadowRoot hoisting (default `false`). */
	hoistProperties?: boolean;
}

export interface ScopedCSSResult {
	css: string;
	fontFacesCss: string;
	propertiesCss: string;
	rules: CSSRuleNode[];
	imports: string[];
	keyframes: Map<string, string>;
	fonts: Map<string, string>;
}

export interface ViewportMediaEnv {
	width: number;
	height: number;
	colorScheme: 'light' | 'dark';
	mediaType: 'screen' | 'print';
}

export interface MatchedRule {
	sheetId: number;
	selectorText: string;
	specificity: Specificity;
	order: number;
	declarations: CSSDeclaration[];
}

const DEFAULT_MEDIA_ENV: ViewportMediaEnv = {
	width: 1280,
	height: 720,
	colorScheme: 'light',
	mediaType: 'screen',
};

const INHERITED_PROPERTIES = new Set([
	'color',
	'cursor',
	'direction',
	'font',
	'font-family',
	'font-size',
	'font-style',
	'font-variant',
	'font-weight',
	'letter-spacing',
	'line-height',
	'list-style',
	'list-style-type',
	'text-align',
	'text-indent',
	'text-transform',
	'visibility',
	'white-space',
	'word-spacing',
]);

const BLOCK_TAGS = new Set([
	'address',
	'article',
	'aside',
	'blockquote',
	'body',
	'div',
	'dl',
	'dt',
	'dd',
	'fieldset',
	'figcaption',
	'figure',
	'footer',
	'form',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'header',
	'hr',
	'html',
	'li',
	'main',
	'nav',
	'ol',
	'p',
	'pre',
	'section',
	'table',
	'ul',
]);

const HIDDEN_TAGS = new Set([
	'base',
	'head',
	'link',
	'meta',
	'noscript',
	'script',
	'style',
	'template',
	'title',
]);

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
const REMAP_HINT_RE = /:(?:root|host-context\()|html|body/i;
const VIEWPORT_UNIT_HINT_RE = /v[whm]/i;
const IMPORT_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/i;
const IMPORT_STR_RE = /^(?:"([^"]*)"|'([^']*)')/;
const CLOSING_STYLE_RE = /<\/style/gi;

function isCssSpaceCode(c: number): boolean {
	return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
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
	const parts: string[] = [];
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
				const limit = i + 7 < len ? i + 7 : len;
				while (end < limit && isHexDigitCode(input.charCodeAt(end))) {
					end++;
				}
				const cp = Number.parseInt(input.slice(i + 1, end), 16);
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
					parts.push(input.slice(lastCopy, i), decoded);
					lastCopy = after;
				}
				i = after;
				continue;
			}
			if (nextCode === 10 || nextCode === 13 || nextCode === 12) {
				const skip = nextCode === 13 && input.charCodeAt(i + 2) === 10 ? 3 : 2;
				if (decodeAll) {
					parts.push(input.slice(lastCopy, i));
					lastCopy = i + skip;
				}
				i += skip;
				continue;
			}
			if (decodeAll || isIdentCharCode(nextCode)) {
				parts.push(input.slice(lastCopy, i), input[i + 1]);
				lastCopy = i + 2;
			}
			i += 2;
			continue;
		}
		i++;
	}

	if (parts.length === 0) return input;
	if (lastCopy < len) parts.push(input.slice(lastCopy));
	return parts.join('');
}

function stripComments(css: string): string {
	if (css.indexOf('/*') < 0) return css;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;
	const len = css.length;
	let quote = 0;
	while (i < len) {
		const c = css.charCodeAt(i);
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
		if (c === 47 && css.charCodeAt(i + 1) === 42) {
			if (i > lastCopy) parts.push(css.slice(lastCopy, i));
			const end = css.indexOf('*/', i + 2);
			i = end < 0 ? len : end + 2;
			lastCopy = i;
			continue;
		}
		i++;
	}
	if (parts.length === 0) return css;
	if (lastCopy < len) parts.push(css.slice(lastCopy));
	return parts.join('');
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

	const propRaw = raw.slice(pStart, pEnd);
	const isCustomProp =
		propRaw.charCodeAt(0) === 45 && propRaw.charCodeAt(1) === 45;
	if (vEnd <= vStart) {
		// Preserve whitespace-only custom properties (e.g. LightningCSS
		// `--lightningcss-light: ;` / Tailwind `--tw-empty: ;` toggles).
		if (!isCustomProp) return;
		out.push({ property: propRaw, value: ' ', important: false });
		return;
	}

	const property = isCustomProp ? propRaw : propRaw.toLowerCase();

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
					const atName = raw.slice(headStart + 1, nameEnd).toLowerCase();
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
	return parseDeclarationsRange(raw, 0, raw.length);
}

function findMatchingBrace(input: string, openIdx: number): number {
	let depth = 1;
	let quote = 0;
	const len = input.length;
	for (let i = openIdx + 1; i < len; i++) {
		const c = input.charCodeAt(i);
		if (quote !== 0) {
			if (c === 92) i++;
			else if (c === quote) quote = 0;
			continue;
		}
		if (c === 34 || c === 39) quote = c;
		else if (c === 123) depth++;
		else if (c === 125) {
			depth--;
			if (depth === 0) return i;
		}
	}
	return len;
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
			while (i < len && isIdentCharCode(clean.charCodeAt(i))) i++;
			const name = clean.slice(pos + 1, i).toLowerCase();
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

			const closeIdx = findMatchingBrace(clean, j);
			const inner = clean.slice(j + 1, closeIdx);
			pos = closeIdx + 1;

			if (
				name === 'media' ||
				name === 'supports' ||
				name === 'layer' ||
				name === 'container' ||
				name === 'scope'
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
	let out = '';
	for (let i = 0; i < input.length; i++) {
		if (input.charCodeAt(i) > 0x20) out += input[i];
	}
	return out;
}

function isUnsafeCssUrl(rawUrl: string): boolean {
	const decoded = decodeCssEscapes(rawUrl, true);
	const compact = stripAsciiControlAndSpace(decoded).toLowerCase();
	if (!compact) return false;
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

function defaultResolveUrl(rawUrl: string, baseUrl?: string): string {
	const trimmed = decodeCssEscapes(rawUrl, true).trim();
	if (!trimmed) return trimmed;
	if (isUnsafeCssUrl(trimmed)) return 'data:,';
	if (
		trimmed.startsWith('data:') ||
		trimmed.startsWith('blob:') ||
		trimmed.startsWith('#')
	) {
		return trimmed;
	}
	if (!baseUrl) return trimmed;
	try {
		const resolved = new URL(trimmed, baseUrl).href;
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
		input.slice(i, i + 10).toLowerCase() === 'image-set('
	) {
		return i + 10;
	}
	if (
		c === 45 &&
		i + 18 <= len &&
		input.slice(i, i + 18).toLowerCase() === '-webkit-image-set('
	) {
		return i + 18;
	}
	return -1;
}

function resolveCssUrlToken(
	raw: string,
	baseUrl: string | undefined,
	resolver: (rawUrl: string, baseUrl?: string) => string,
): string {
	const resolved = isUnsafeCssUrl(raw) ? 'data:,' : resolver(raw, baseUrl);
	const safeResolved = isUnsafeCssUrl(resolved) ? 'data:,' : resolved;
	return safeResolved.replace(/"/g, '\\"');
}

function rewriteImageSetBody(
	body: string,
	baseUrl: string | undefined,
	resolver: (rawUrl: string, baseUrl?: string) => string,
): string {
	const parts: string[] = [];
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
				parts.push(body.slice(lastCopy, i), `"${escaped}"`);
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
				parts.push(body.slice(lastCopy, i), `url("${escaped}")`);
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

	if (parts.length === 0) return body;
	if (lastCopy < len) parts.push(body.slice(lastCopy));
	return parts.join('');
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
	const normalized = decodeCssEscapes(value, false);
	if (normalized.indexOf('(') < 0 || !URL_FUNC_RE.test(normalized)) {
		return normalized;
	}
	const resolver = resolveUrl ?? defaultResolveUrl;
	const parts: string[] = [];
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
				parts.push(normalized.slice(lastCopy, imgSetStart), rewritten, ')');
				lastCopy = j + 1;
				i = j + 1;
				continue;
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
				parts.push(normalized.slice(lastCopy, i), `url("${escaped}")`);
				lastCopy = end.endIdx;
				i = end.endIdx;
				continue;
			}
		}
		i++;
	}

	if (parts.length === 0) return normalized;
	if (lastCopy < len) parts.push(normalized.slice(lastCopy));
	return parts.join('');
}

/**
 * Remaps `:root`, `html`, and `body` selectors to `:host`, `.stomp-html`, and
 * `.stomp-body` without corrupting class names, IDs, or attribute selectors,
 * and neutralizes `:host-context(...)` so guest CSS cannot probe host ancestors.
 */
export function remapRootSelector(
	selectorText: string,
	htmlClass = 'stomp-html',
	bodyClass = 'stomp-body',
): string {
	const input = decodeCssEscapes(selectorText, false);
	if (!REMAP_HINT_RE.test(input)) return input;
	const htmlSel = `.${htmlClass}`;
	const bodySel = `.${bodyClass}`;
	const parts: string[] = [];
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
				parts.push(input.slice(lastCopy, i), ':not(*)');
				lastCopy = j;
				i = j;
				continue;
			}

			// Match `:root` pseudo-class (not `::root`). Inside functional
			// pseudo-classes (`:is(:root)`, `:where(:root)`), compound selectors
			// (`:root.dark`, `:root[dir]`), or direct child combinators
			// (`:root > body`), map to `.stomp-html` so Chromium matches cleanly.
			if (matchAsciiLower4(input, i + 1, 114, 111, 111, 116)) {
				const nextCode = i + 5 < len ? input.charCodeAt(i + 5) : 0;
				if (!isIdentCharCode(nextCode)) {
					const compoundedRight =
						nextCode === 46 ||
						nextCode === 35 ||
						nextCode === 91 ||
						nextCode === 58;
					const compoundedLeft =
						prevCode !== 0 &&
						!isCssSpaceCode(prevCode) &&
						prevCode !== 44 &&
						prevCode !== 62 &&
						prevCode !== 43 &&
						prevCode !== 126 &&
						prevCode !== 40;
					const compounded = compoundedRight || compoundedLeft;
					let hasChildCombinator = false;
					if (!compounded && parenDepth === 0) {
						let k = i + 5;
						while (k < len && isCssSpaceCode(input.charCodeAt(k))) k++;
						if (k < len && input.charCodeAt(k) === 62) {
							hasChildCombinator = true;
						}
					}
					const useHtml = compounded || parenDepth > 0 || hasChildCombinator;
					parts.push(input.slice(lastCopy, i), useHtml ? htmlSel : ':host');
					lastCopy = i + 5;
					i += 5;
					continue;
				}
			}
		}

		// Match type selectors `html` and `body` only when not preceded by `.`, `#`, `:`, `-`, or an ident char.
		const lower = c | 32;
		if (
			(lower === 104 || lower === 98) &&
			(prevCode === 0 ||
				isCssSpaceCode(prevCode) ||
				prevCode === 44 ||
				prevCode === 62 ||
				prevCode === 43 ||
				prevCode === 126 ||
				prevCode === 40)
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
					parts.push(input.slice(lastCopy, i), isHtml ? htmlSel : bodySel);
					lastCopy = i + 4;
					i += 4;
					continue;
				}
			}
		}

		i++;
	}

	if (parts.length === 0) return input;
	if (lastCopy < len) parts.push(input.slice(lastCopy));
	return parts.join('');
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

const FONT_SIZE_KEYWORDS = new Set([
	'xx-small',
	'x-small',
	'small',
	'medium',
	'large',
	'x-large',
	'xx-large',
	'xxx-large',
	'smaller',
	'larger',
]);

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
		const lower = token.toLowerCase();
		const firstCode = token.charCodeAt(0);
		const isSize =
			(firstCode >= 48 && firstCode <= 57) ||
			(firstCode === 46 &&
				token.length > 1 &&
				token.charCodeAt(1) >= 48 &&
				token.charCodeAt(1) <= 57) ||
			FONT_SIZE_KEYWORDS.has(lower) ||
			lower.startsWith('calc(') ||
			lower.startsWith('clamp(') ||
			lower.startsWith('min(') ||
			lower.startsWith('max(') ||
			lower.startsWith('var(');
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
	const prefix = value.slice(0, sizeEnd);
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
	const parts = value.split(',');
	return parts
		.map((part) => {
			const raw = unquoteFontFamily(part);
			const mapped = fontMap.get(raw.toLowerCase());
			return mapped ? `"${mapped}"` : part.trim();
		})
		.join(', ');
}

export function rewriteAnimationValue(
	value: string,
	keyframeMap: Map<string, string>,
): string {
	if (keyframeMap.size === 0) return value;
	return value
		.split(',')
		.map((item) =>
			item
				.trim()
				.split(/\s+/)
				.map((token) => {
					if (CSS_ANIMATION_KEYWORDS.has(token.toLowerCase())) return token;
					return keyframeMap.get(token) ?? token;
				})
				.join(' '),
		)
		.join(', ');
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

const VIEWPORT_UNIT_MAP: Record<string, string> = Object.assign(
	Object.create(null),
	{
		vw: 'cqw',
		vh: 'cqh',
		vmin: 'cqmin',
		vmax: 'cqmax',
		dvw: 'cqw',
		dvh: 'cqh',
		svw: 'cqw',
		svh: 'cqh',
		lvw: 'cqw',
		lvh: 'cqh',
		dvmin: 'cqmin',
		dvmax: 'cqmax',
		svmin: 'cqmin',
		svmax: 'cqmax',
		lvmin: 'cqmin',
		lvmax: 'cqmax',
	},
);

export function makeSafeCssPrefix(instanceId: string): string {
	return `stomp-${instanceId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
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
	const parts: string[] = [];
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
				while (j < len && isIdentCharCode(value.charCodeAt(j))) j++;
				if (j - nameStart > 2) {
					const propName = value.slice(nameStart, j);
					if (!propName.startsWith(fullPrefix)) {
						parts.push(
							value.slice(lastCopy, nameStart),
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

	if (parts.length === 0) return value;
	if (lastCopy < len) parts.push(value.slice(lastCopy));
	return parts.join('');
}

export function scopeViewportUnitsInValue(value: string): string {
	if (value.indexOf('v') < 0 && value.indexOf('V') < 0) return value;
	if (!VIEWPORT_UNIT_HINT_RE.test(value)) return value;
	const parts: string[] = [];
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
				if (
					j > unitStart &&
					(j >= len || !isIdentCharCode(value.charCodeAt(j)))
				) {
					const unit = value.slice(unitStart, j).toLowerCase();
					const mapped = VIEWPORT_UNIT_MAP[unit];
					if (mapped) {
						parts.push(value.slice(lastCopy, unitStart), mapped);
						lastCopy = j;
						i = j;
						continue;
					}
				}
				i = j;
				continue;
			}
		}

		i++;
	}

	if (parts.length === 0) return value;
	if (lastCopy < len) parts.push(value.slice(lastCopy));
	return parts.join('');
}

export function scopeCSS(
	css: string,
	options: ScopeCSSOptions,
): ScopedCSSResult {
	const prefix = makeSafeCssPrefix(options.instanceId);
	const namespaceCustomProps = options.namespaceCustomProps === true;
	const scopeViewportUnits = options.scopeViewportUnits === true;
	const hoistFontFaces = options.hoistFontFaces === true;
	const hoistProperties = options.hoistProperties === true;
	const rules = parseStylesheet(css);
	const imports: string[] = [];
	const fontFaceChunks: string[] = [];
	const propertyChunks: string[] = [];
	const keyframes = options.sharedKeyframes ?? new Map<string, string>();
	const fonts = options.sharedFonts ?? new Map<string, string>();
	const htmlClass = options.htmlClass ?? 'stomp-html';
	const bodyClass = options.bodyClass ?? 'stomp-body';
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
					const name = rule.prelude.trim();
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

	function emitDecls(decls: CSSDeclaration[]): string {
		let declStr = '';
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
			if (value.indexOf('(') >= 0) {
				value = rewriteCssUrls(value, options.baseUrl, resolver);
				if (namespaceCustomProps && value.indexOf('--') >= 0) {
					value = namespaceCustomPropertiesInValue(value, prefix);
				}
			}
			if (
				scopeViewportUnits &&
				(value.indexOf('v') >= 0 || value.indexOf('V') >= 0)
			) {
				value = scopeViewportUnitsInValue(value);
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
			} else if (
				hasFonts &&
				isCustomProp &&
				prop.toLowerCase().includes('font')
			) {
				value = rewriteFontFamilyValue(value, fonts);
			}
			if (di > 0) declStr += ' ';
			declStr += d.important
				? `${property}: ${value} !important;`
				: `${property}: ${value};`;
		}
		return declStr;
	}

	// Second pass: rewrite selectors, URLs, animation names, and font families.
	function emitRules(list: CSSRuleNode[]): string {
		const chunks: string[] = [];
		for (let idx = 0; idx < list.length; idx++) {
			const rule = list[idx];
			if (rule.type === 'style') {
				const scopedSelector = remapRootSelector(
					rule.selectorText,
					htmlClass,
					bodyClass,
				);
				const declStr = emitDecls(rule.declarations);
				const nestedStr =
					rule.nestedRules && rule.nestedRules.length > 0
						? emitRules(rule.nestedRules)
						: '';
				if (declStr && nestedStr) {
					chunks.push(`${scopedSelector} { ${declStr} ${nestedStr} }`);
				} else if (nestedStr) {
					chunks.push(`${scopedSelector} { ${nestedStr} }`);
				} else {
					chunks.push(`${scopedSelector} { ${declStr} }`);
				}
			} else if (rule.name === 'import') {
				// @import rules are resolved through the virtual network, never left raw.
				continue;
			} else if (
				rule.name === 'keyframes' ||
				rule.name === '-webkit-keyframes'
			) {
				const mapped =
					keyframes.get(rule.prelude.trim()) ?? rule.prelude.trim();
				let rawBlock = rewriteCssUrls(
					rule.rawBlock ?? '',
					options.baseUrl,
					resolver,
				);
				if (namespaceCustomProps) {
					rawBlock = namespaceCustomPropertiesInValue(rawBlock, prefix);
				}
				if (scopeViewportUnits) {
					rawBlock = scopeViewportUnitsInValue(rawBlock);
				}
				chunks.push(`@${rule.name} ${mapped} { ${rawBlock} }`);
			} else if (rule.name === 'font-face' && rule.declarations) {
				const decls = rule.declarations;
				const declParts: string[] = [];
				for (let di = 0; di < decls.length; di++) {
					const d = decls[di];
					let value = rewriteCssUrls(d.value, options.baseUrl, fontResolver);
					if (d.property === 'font-family') {
						const family = unquoteFontFamily(value);
						const mapped = fonts.get(family.toLowerCase());
						if (mapped) value = `"${mapped}"`;
					}
					declParts.push(
						d.important
							? `${d.property}: ${value} !important;`
							: `${d.property}: ${value};`,
					);
				}
				const fontRule = `@font-face { ${declParts.join(' ')} }`;
				fontFaceChunks.push(fontRule);
				if (!hoistFontFaces) {
					chunks.push(fontRule);
				}
			} else if (rule.block || rule.declarations) {
				const declStr = rule.declarations ? emitDecls(rule.declarations) : '';
				const innerCss = rule.block ? emitRules(rule.block) : '';
				const body =
					declStr && innerCss ? `${declStr} ${innerCss}` : declStr || innerCss;
				const head = rule.prelude
					? `@${rule.name} ${rule.prelude}`
					: `@${rule.name}`;
				chunks.push(`${head} { ${body} }`);
			} else if (rule.rawBlock !== null) {
				const prelude =
					namespaceCustomProps &&
					rule.name === 'property' &&
					rule.prelude.trim().startsWith('--')
						? namespaceCustomPropertyName(rule.prelude.trim(), prefix)
						: rule.prelude;
				let rawBlock = rewriteCssUrls(rule.rawBlock, options.baseUrl, resolver);
				if (namespaceCustomProps) {
					rawBlock = namespaceCustomPropertiesInValue(rawBlock, prefix);
				}
				if (scopeViewportUnits) {
					rawBlock = scopeViewportUnitsInValue(rawBlock);
				}
				const atRuleCss = `@${rule.name} ${prelude} { ${rawBlock} }`;
				if (rule.name === 'property') {
					propertyChunks.push(atRuleCss);
					if (!hoistProperties) {
						chunks.push(atRuleCss);
					}
				} else {
					chunks.push(atRuleCss);
				}
			} else {
				chunks.push(`@${rule.name} ${rule.prelude};`);
			}
		}
		return chunks.join('\n');
	}

	const rawCss = emitRules(rules);
	const escapedCss =
		rawCss.indexOf('</') >= 0
			? rawCss.replace(CLOSING_STYLE_RE, '<\\/style')
			: rawCss;
	const rawFontFacesCss = fontFaceChunks.join('\n');
	const escapedFontFacesCss =
		rawFontFacesCss.indexOf('</') >= 0
			? rawFontFacesCss.replace(CLOSING_STYLE_RE, '<\\/style')
			: rawFontFacesCss;
	const rawPropertiesCss = propertyChunks.join('\n');
	const escapedPropertiesCss =
		rawPropertiesCss.indexOf('</') >= 0
			? rawPropertiesCss.replace(CLOSING_STYLE_RE, '<\\/style')
			: rawPropertiesCss;

	return {
		css: escapedCss,
		fontFacesCss: escapedFontFacesCss,
		propertiesCss: escapedPropertiesCss,
		rules,
		imports,
		keyframes,
		fonts,
	};
}

export interface HostResetCSSOptions {
	rootClass?: string;
	htmlClass?: string;
	bodyClass?: string;
}

export function buildHostResetCSS(options: HostResetCSSOptions = {}): string {
	const rootClass = options.rootClass ?? 'stomp-root';
	const htmlClass = options.htmlClass ?? 'stomp-html';
	const bodyClass = options.bodyClass ?? 'stomp-body';
	return [
		':host { all: initial; display: block; width: 100%; height: 100%; box-sizing: border-box; contain: layout style paint; isolation: isolate; }',
		`.${rootClass} { display: block; position: relative; width: 100%; height: 100%; box-sizing: border-box; overflow: auto; contain: layout style paint; isolation: isolate; container-type: size; }`,
		'@layer stomp-reset {',
		`.${htmlClass} { display: block; width: 100%; height: 100%; min-height: 100%; }`,
		`.${bodyClass} { display: block; width: 100%; min-height: 100%; }`,
		'}',
	].join('\n');
}

function evaluateMediaQuery(query: string, env: ViewportMediaEnv): boolean {
	const list = query.split(',');
	for (const part of list) {
		if (evaluateSingleMedia(part.trim().toLowerCase(), env)) return true;
	}
	return false;
}

function evaluateSingleMedia(query: string, env: ViewportMediaEnv): boolean {
	if (!query || query === 'all') return true;
	const negated = query.startsWith('not ');
	const body = negated ? query.slice(4).trim() : query.replace(/^only\s+/, '');
	const clauses = body.split(/\s+and\s+/);
	let ok = true;

	for (const clause of clauses) {
		const c = clause.trim();
		if (c === 'all') continue;
		if (c === 'screen') {
			if (env.mediaType !== 'screen') ok = false;
			continue;
		}
		if (c === 'print') {
			if (env.mediaType !== 'print') ok = false;
			continue;
		}
		const feat = /^\(\s*([a-z-]+)\s*:\s*([^)]+)\s*\)$/.exec(c);
		if (!feat) continue;
		const name = feat[1];
		const val = feat[2].trim();
		if (name === 'min-width') {
			const px = Number.parseFloat(val);
			if (Number.isFinite(px) && env.width < px) ok = false;
		} else if (name === 'max-width') {
			const px = Number.parseFloat(val);
			if (Number.isFinite(px) && env.width > px) ok = false;
		} else if (name === 'min-height') {
			const px = Number.parseFloat(val);
			if (Number.isFinite(px) && env.height < px) ok = false;
		} else if (name === 'max-height') {
			const px = Number.parseFloat(val);
			if (Number.isFinite(px) && env.height > px) ok = false;
		} else if (name === 'prefers-color-scheme') {
			if (val !== env.colorScheme) ok = false;
		} else if (name === 'orientation') {
			const actual = env.width >= env.height ? 'landscape' : 'portrait';
			if (val !== actual) ok = false;
		} else if (name === 'forced-colors') {
			if (val !== 'none') ok = false;
		} else if (name === 'prefers-reduced-motion') {
			if (val !== 'no-preference') ok = false;
		} else if (name === 'prefers-contrast') {
			if (val !== 'no-preference') ok = false;
		} else if (name === 'pointer' || name === 'any-pointer') {
			if (val !== 'fine') ok = false;
		} else if (name === 'hover' || name === 'any-hover') {
			if (val !== 'hover') ok = false;
		} else {
			ok = false;
		}
	}

	return negated ? !ok : ok;
}

function compareSpecificity(a: Specificity, b: Specificity): number {
	if (a[0] !== b[0]) return a[0] - b[0];
	if (a[1] !== b[1]) return a[1] - b[1];
	return a[2] - b[2];
}

function resolveVarFunctions(
	value: string,
	props: Map<string, string>,
	depth = 0,
): string {
	if (depth > 8 || !value.includes('var(')) return value;
	return value.replace(
		/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([^)]+))?\)/g,
		(_m, varName: string, fallback: string | undefined) => {
			const resolved = props.get(varName);
			if (resolved !== undefined) {
				return resolveVarFunctions(resolved, props, depth + 1);
			}
			if (fallback !== undefined) {
				return resolveVarFunctions(fallback.trim(), props, depth + 1);
			}
			return '';
		},
	);
}

interface CompiledRule {
	sheetId: number;
	order: number;
	media: string | null;
	selectorText: string;
	parsedSelectors: ComplexSelector[];
	declarations: CSSDeclaration[];
}

export interface ComputedStyleResult {
	getPropertyValue(property: string): string;
	toObject(): Record<string, string>;
}

interface SheetRuleIndex {
	byId: Map<string, CompiledRule[]>;
	byClass: Map<string, CompiledRule[]>;
	byTag: Map<string, CompiledRule[]>;
	universal: CompiledRule[];
}

function indexCompiledRules(rules: CompiledRule[]): SheetRuleIndex {
	const byId = new Map<string, CompiledRule[]>();
	const byClass = new Map<string, CompiledRule[]>();
	const byTag = new Map<string, CompiledRule[]>();
	const universal: CompiledRule[] = [];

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
				pushBucket(byClass, subject.classes[0], rule);
			} else if (subject.tag) {
				pushBucket(byTag, subject.tag, rule);
			} else if (!addedUniversal) {
				universal.push(rule);
				addedUniversal = true;
			}
		}
	}

	return { byId, byClass, byTag, universal };
}

export class ScopedStyleEngine {
	readonly instanceId: string;
	private mediaEnv: ViewportMediaEnv;
	private nextSheetId = 1;
	private nextOrder = 1;
	private readonly mediaEvalCache = new Map<string, boolean>();
	private readonly sheets = new Map<
		number,
		{ scopedCss: string; rules: CompiledRule[]; index: SheetRuleIndex }
	>();

	constructor(instanceId: string, mediaEnv: Partial<ViewportMediaEnv> = {}) {
		this.instanceId = instanceId;
		this.mediaEnv = { ...DEFAULT_MEDIA_ENV, ...mediaEnv };
	}

	setMediaEnv(env: Partial<ViewportMediaEnv>): void {
		this.mediaEnv = { ...this.mediaEnv, ...env };
		this.mediaEvalCache.clear();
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
		const scoped = scopeCSS(css, {
			instanceId: this.instanceId,
			baseUrl: options.baseUrl,
			resolveUrl: options.resolveUrl,
			namespaceCustomProps: options.namespaceCustomProps,
			scopeViewportUnits: options.scopeViewportUnits,
		});

		const compiled: CompiledRule[] = [];
		const compileList = (list: CSSRuleNode[], media: string | null): void => {
			for (const node of list) {
				if (node.type === 'style') {
					let parsedSelectors: ComplexSelector[];
					try {
						parsedSelectors = parseSelectorList(node.selectorText);
					} catch {
						continue;
					}
					compiled.push({
						sheetId,
						order: this.nextOrder++,
						media,
						selectorText: node.selectorText,
						parsedSelectors,
						declarations: node.declarations,
					});
				} else if (node.name === 'media' && node.block) {
					compileList(
						node.block,
						media ? `${media} and ${node.prelude}` : node.prelude,
					);
				} else if (
					(node.name === 'supports' || node.name === 'layer') &&
					node.block
				) {
					compileList(node.block, media);
				}
			}
		};
		compileList(scoped.rules, null);

		this.sheets.set(sheetId, {
			scopedCss: scoped.css,
			rules: compiled,
			index: indexCompiledRules(compiled),
		});
		return { sheetId, scoped };
	}

	removeStylesheet(sheetId: number): boolean {
		return this.sheets.delete(sheetId);
	}

	getScopedStyleTexts(): string[] {
		const out: string[] = [];
		for (const entry of this.sheets.values()) {
			out.push(entry.scopedCss);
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

	getMatchedRules(element: VirtualElement): MatchedRule[] {
		const matched: MatchedRule[] = [];
		const elId = element.id;
		const elTag = element.localName;
		const rawClass = element.getAttribute('class');
		const classList = rawClass ? rawClass.trim().split(/\s+/) : null;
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
					matched.push({
						sheetId: rule.sheetId,
						selectorText: rule.selectorText,
						specificity: bestSpec,
						order: rule.order,
						declarations: rule.declarations,
					});
				}
			}
		};

		for (const entry of this.sheets.values()) {
			const idx = entry.index;
			if (elId) checkBucket(idx.byId.get(elId));
			if (classList) {
				for (let c = 0; c < classList.length; c++) {
					const cls = classList[c];
					if (cls) checkBucket(idx.byClass.get(cls));
				}
			}
			if (elTag) checkBucket(idx.byTag.get(elTag));
			if (idx.universal.length > 0) checkBucket(idx.universal);
		}

		matched.sort((a, b) => {
			const cmp = compareSpecificity(a.specificity, b.specificity);
			return cmp !== 0 ? cmp : a.order - b.order;
		});
		return matched;
	}

	getComputedStyle(element: VirtualElement): ComputedStyleResult {
		const map = this.computeStyleMap(element);
		return {
			getPropertyValue(property: string): string {
				const key = property.startsWith('--')
					? property
					: property.toLowerCase();
				return map.get(key) ?? '';
			},
			toObject(): Record<string, string> {
				const obj: Record<string, string> = {};
				for (const [k, v] of map) obj[k] = v;
				return obj;
			},
		};
	}

	private computeStyleMap(element: VirtualElement): Map<string, string> {
		const result = new Map<string, string>();

		// Inherit from parent element chain.
		if (element.parentElement) {
			const parentMap = this.computeStyleMap(element.parentElement);
			for (const [k, v] of parentMap) {
				if (k.startsWith('--') || INHERITED_PROPERTIES.has(k)) {
					result.set(k, v);
				}
			}
		}

		// UA default display.
		if (HIDDEN_TAGS.has(element.localName)) {
			result.set('display', 'none');
		} else if (BLOCK_TAGS.has(element.localName)) {
			result.set('display', 'block');
		} else {
			result.set('display', 'inline');
		}

		const matched = this.getMatchedRules(element);
		const importantRules: CSSDeclaration[] = [];

		// Normal author rules (already sorted by specificity, then source order).
		for (const rule of matched) {
			for (const decl of rule.declarations) {
				if (decl.important) {
					importantRules.push(decl);
				} else {
					result.set(decl.property, decl.value);
				}
			}
		}

		// Inline style normal declarations.
		const inlineImportant: CSSDeclaration[] = [];
		const rawInline = element.getAttribute('style');
		if (rawInline) {
			const inlineDecls = parseDeclarations(rawInline);
			for (const decl of inlineDecls) {
				if (decl.important) {
					inlineImportant.push(decl);
				} else {
					result.set(decl.property, decl.value);
				}
			}
		}

		// !important author rules.
		for (const decl of importantRules) {
			result.set(decl.property, decl.value);
		}

		// !important inline declarations (highest priority).
		for (const decl of inlineImportant) {
			result.set(decl.property, decl.value);
		}

		// Resolve var(...) custom property references.
		for (const [k, v] of result) {
			if (v.includes('var(')) {
				result.set(k, resolveVarFunctions(v, result));
			}
		}

		return result;
	}

	clear(): void {
		this.sheets.clear();
		this.mediaEvalCache.clear();
	}
}
