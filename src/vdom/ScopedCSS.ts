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
}

export interface ScopedCSSResult {
	css: string;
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

function decodeCssEscapes(input: string, decodeAll = false): string {
	if (!input.includes('\\')) return input;
	const parts: string[] = [];
	const len = input.length;
	let lastCopy = 0;
	let i = 0;
	let quote = '';

	while (i < len) {
		const ch = input[i];
		if (!decodeAll) {
			if (quote) {
				if (ch === '\\' && i + 1 < len) {
					i += 2;
					continue;
				}
				if (ch === quote) quote = '';
				i++;
				continue;
			}
			if (ch === '"' || ch === "'") {
				quote = ch;
				i++;
				continue;
			}
		}

		if (ch === '\\' && i + 1 < len) {
			const next = input[i + 1];
			if (/[0-9a-fA-F]/.test(next)) {
				let end = i + 2;
				while (end < len && end < i + 7 && /[0-9a-fA-F]/.test(input[end])) {
					end++;
				}
				const cp = Number.parseInt(input.slice(i + 1, end), 16);
				let after = end;
				if (after < len) {
					if (input[after] === '\r' && input[after + 1] === '\n') {
						after += 2;
					} else if (
						input[after] === ' ' ||
						input[after] === '\t' ||
						input[after] === '\n' ||
						input[after] === '\r' ||
						input[after] === '\f'
					) {
						after += 1;
					}
				}
				const decoded =
					cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
						? '\uFFFD'
						: String.fromCodePoint(cp);
				if (decodeAll || /[A-Za-z0-9_:-]/.test(decoded)) {
					parts.push(input.slice(lastCopy, i), decoded);
					lastCopy = after;
				}
				i = after;
				continue;
			}
			if (next === '\n' || next === '\r' || next === '\f') {
				const skip = next === '\r' && input[i + 2] === '\n' ? 3 : 2;
				if (decodeAll) {
					parts.push(input.slice(lastCopy, i));
					lastCopy = i + skip;
				}
				i += skip;
				continue;
			}
			if (decodeAll || /[A-Za-z0-9_-]/.test(next)) {
				parts.push(input.slice(lastCopy, i), next);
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
	if (!css.includes('/*')) return css;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;
	const len = css.length;
	let quote = '';
	while (i < len) {
		const ch = css[i];
		if (quote) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
			continue;
		}
		if (ch === '/' && css[i + 1] === '*') {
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

export function parseDeclarations(raw: string): CSSDeclaration[] {
	const out: CSSDeclaration[] = [];
	const parts: string[] = [];
	let start = 0;
	let quote = '';
	let parens = 0;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '(') parens++;
		else if (ch === ')' && parens > 0) parens--;
		else if (ch === ';' && parens === 0) {
			parts.push(raw.slice(start, i));
			start = i + 1;
		}
	}
	if (start < raw.length) parts.push(raw.slice(start));

	for (const part of parts) {
		const colon = part.indexOf(':');
		if (colon < 0) continue;
		const propRaw = part.slice(0, colon).trim();
		const property = propRaw.startsWith('--') ? propRaw : propRaw.toLowerCase();
		let value = part.slice(colon + 1).trim();
		if (!property || !value) continue;
		let important = false;
		if (/!\s*important$/i.test(value)) {
			important = true;
			value = value.replace(/!\s*important$/i, '').trim();
		}
		out.push({ property, value, important });
	}
	return out;
}

function findMatchingBrace(input: string, openIdx: number): number {
	let depth = 1;
	let quote = '';
	for (let i = openIdx + 1; i < input.length; i++) {
		const ch = input[i];
		if (quote) {
			if (ch === '\\') i++;
			else if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return input.length;
}

export function parseStylesheet(css: string): CSSRuleNode[] {
	const clean = decodeCssEscapes(stripComments(css), false);
	const rules: CSSRuleNode[] = [];
	const len = clean.length;
	let pos = 0;

	while (pos < len) {
		while (pos < len && /\s/.test(clean[pos])) pos++;
		if (pos >= len) break;

		if (clean[pos] === '@') {
			let i = pos + 1;
			while (i < len && /[A-Za-z0-9_-]/.test(clean[i])) i++;
			const name = clean.slice(pos + 1, i).toLowerCase();
			let quote = '';
			let j = i;
			while (j < len) {
				const ch = clean[j];
				if (quote) {
					if (ch === '\\') j++;
					else if (ch === quote) quote = '';
					j++;
					continue;
				}
				if (ch === '"' || ch === "'") {
					quote = ch;
				} else if (ch === ';' || ch === '{') {
					break;
				}
				j++;
			}

			const prelude = clean.slice(i, j).trim();
			if (j >= len || clean[j] === ';') {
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
					block: parseStylesheet(inner),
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
					declarations: parseDeclarations(inner),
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
		let quote = '';
		while (j < len) {
			const ch = clean[j];
			if (quote) {
				if (ch === '\\') j++;
				else if (ch === quote) quote = '';
				j++;
				continue;
			}
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === '{') break;
			j++;
		}
		if (j >= len) break;

		const selectorText = clean.slice(pos, j).trim();
		const closeIdx = findMatchingBrace(clean, j);
		const body = clean.slice(j + 1, closeIdx);
		pos = closeIdx + 1;

		if (selectorText) {
			rules.push({
				type: 'style',
				selectorText,
				declarations: parseDeclarations(body),
			});
		}
	}

	return rules;
}

const SAFE_CSS_DATA_RE =
	/^data:(?:image\/(?:png|jpeg|jpg|gif|webp|bmp|ico|x-icon|avif)|font\/[a-z0-9.+-]+|application\/(?:font-woff2?|vnd\.ms-fontobject|x-font-(?:ttf|woff|opentype)))[;,]/i;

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
	if (isUnsafeCssUrl(trimmed)) return 'about:invalid';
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
		return isUnsafeCssUrl(resolved) ? 'about:invalid' : resolved;
	} catch {
		return trimmed;
	}
}

export function rewriteCssUrls(
	value: string,
	baseUrl?: string,
	resolveUrl?: (rawUrl: string, baseUrl?: string) => string,
): string {
	const normalized = decodeCssEscapes(value, false);
	if (!/url\s*\(/i.test(normalized)) return normalized;
	const resolver = resolveUrl ?? defaultResolveUrl;
	const parts: string[] = [];
	const len = normalized.length;
	let lastCopy = 0;
	let i = 0;
	let quote = '';

	while (i < len) {
		const ch = normalized[i];
		if (quote) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
			continue;
		}
		if (
			(ch === 'u' || ch === 'U') &&
			(normalized[i + 1] === 'r' || normalized[i + 1] === 'R') &&
			(normalized[i + 2] === 'l' || normalized[i + 2] === 'L') &&
			normalized[i + 3] === '(' &&
			(i === 0 || !/[A-Za-z0-9_-]/.test(normalized[i - 1]))
		) {
			let j = i + 4;
			while (j < len && /\s/.test(normalized[j])) j++;
			let raw: string;
			let endIdx = -1;
			if (j < len && (normalized[j] === '"' || normalized[j] === "'")) {
				const q = normalized[j];
				const strStart = j + 1;
				j++;
				while (j < len) {
					if (normalized[j] === '\\' && j + 1 < len) {
						j += 2;
						continue;
					}
					if (normalized[j] === q) break;
					j++;
				}
				raw = normalized.slice(strStart, j);
				if (j < len && normalized[j] === q) j++;
				while (j < len && /\s/.test(normalized[j])) j++;
				if (j < len && normalized[j] === ')') {
					endIdx = j + 1;
				}
			} else {
				const rawStart = j;
				let depth = 0;
				while (j < len) {
					const c = normalized[j];
					if (c === '\\' && j + 1 < len) {
						j += 2;
						continue;
					}
					if (c === '(') {
						depth++;
					} else if (c === ')') {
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

			if (endIdx !== -1) {
				const resolved = isUnsafeCssUrl(raw)
					? 'about:invalid'
					: resolver(raw, baseUrl);
				const safeResolved = isUnsafeCssUrl(resolved)
					? 'about:invalid'
					: resolved;
				parts.push(
					normalized.slice(lastCopy, i),
					`url("${safeResolved.replace(/"/g, '\\"')}")`,
				);
				lastCopy = endIdx;
				i = endIdx;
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
	const htmlSel = `.${htmlClass}`;
	const bodySel = `.${bodyClass}`;
	const parts: string[] = [];
	let lastCopy = 0;
	let i = 0;
	const len = input.length;
	let quote = '';
	let attrDepth = 0;

	while (i < len) {
		const ch = input[i];
		if (quote) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
			continue;
		}
		if (ch === '[') {
			attrDepth++;
			i++;
			continue;
		}
		if (ch === ']') {
			if (attrDepth > 0) attrDepth--;
			i++;
			continue;
		}
		if (attrDepth > 0) {
			i++;
			continue;
		}

		const prevChar = i > 0 ? input[i - 1] : '';

		// Neutralize `:host-context(...)` so guest CSS cannot probe host document ancestors.
		if (
			ch === ':' &&
			prevChar !== ':' &&
			input.slice(i, i + 14).toLowerCase() === ':host-context('
		) {
			let j = i + 14;
			let depth = 1;
			let innerQuote = '';
			while (j < len && depth > 0) {
				const c = input[j];
				if (innerQuote) {
					if (c === '\\' && j + 1 < len) {
						j += 2;
						continue;
					}
					if (c === innerQuote) innerQuote = '';
				} else if (c === '"' || c === "'") {
					innerQuote = c;
				} else if (c === '(') {
					depth++;
				} else if (c === ')') {
					depth--;
				}
				j++;
			}
			parts.push(input.slice(lastCopy, i), ':not(*)');
			lastCopy = j;
			i = j;
			continue;
		}

		// Match `:root` pseudo-class (not `::root`), mapping compound `:root.dark` to `.stomp-html.dark`.
		if (
			ch === ':' &&
			prevChar !== ':' &&
			input.slice(i, i + 5).toLowerCase() === ':root' &&
			!/[A-Za-z0-9_-]/.test(input[i + 5] ?? '')
		) {
			const next = input[i + 5] ?? '';
			const compounded =
				next === '.' || next === '#' || next === '[' || next === ':';
			parts.push(input.slice(lastCopy, i), compounded ? htmlSel : ':host');
			lastCopy = i + 5;
			i += 5;
			continue;
		}

		// Match type selectors `html` and `body` only when not preceded by `.`, `#`, `:`, `-`, or an ident char.
		const canStartType =
			!prevChar ||
			prevChar === ' ' ||
			prevChar === '\t' ||
			prevChar === '\n' ||
			prevChar === ',' ||
			prevChar === '>' ||
			prevChar === '+' ||
			prevChar === '~' ||
			prevChar === '(';

		if (canStartType) {
			const lower4 = input.slice(i, i + 4).toLowerCase();
			const after4 = input[i + 4] ?? '';
			if (
				(lower4 === 'html' || lower4 === 'body') &&
				after4 !== '|' &&
				!/[A-Za-z0-9_-]/.test(after4)
			) {
				parts.push(
					input.slice(lastCopy, i),
					lower4 === 'html' ? htmlSel : bodySel,
				);
				lastCopy = i + 4;
				i += 4;
				continue;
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

function rewriteFontFamilyValue(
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

function rewriteAnimationValue(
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
	const urlMatch = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/i.exec(
		prelude,
	);
	if (urlMatch) {
		return urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? null;
	}
	const strMatch = /^(?:"([^"]*)"|'([^']*)')/.exec(prelude.trim());
	if (strMatch) {
		return strMatch[1] ?? strMatch[2] ?? null;
	}
	return null;
}

function serializeDeclarations(decls: CSSDeclaration[]): string {
	return decls
		.map((d) => `${d.property}: ${d.value}${d.important ? ' !important' : ''};`)
		.join(' ');
}

const VIEWPORT_UNIT_MAP: Record<string, string> = {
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
};

export function makeSafeCssPrefix(instanceId: string): string {
	return `stomp-${instanceId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function namespaceCustomPropertyName(
	property: string,
	prefix: string,
): string {
	if (!property.startsWith('--')) return property;
	const fullPrefix = `--${prefix}-`;
	if (property.startsWith(fullPrefix)) return property;
	return `${fullPrefix}${property.slice(2)}`;
}

export function namespaceCustomPropertiesInValue(
	value: string,
	prefix: string,
): string {
	if (!value.includes('--')) return value;
	const fullPrefix = `--${prefix}-`;
	const parts: string[] = [];
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = '';

	while (i < len) {
		const ch = value[i];
		if (quote) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
			continue;
		}
		if (
			(ch === 'v' || ch === 'V') &&
			(value[i + 1] === 'a' || value[i + 1] === 'A') &&
			(value[i + 2] === 'r' || value[i + 2] === 'R') &&
			value[i + 3] === '(' &&
			(i === 0 || !/[A-Za-z0-9_-]/.test(value[i - 1]))
		) {
			let j = i + 4;
			while (j < len && /\s/.test(value[j])) j++;
			if (value[j] === '-' && value[j + 1] === '-') {
				const nameStart = j;
				j += 2;
				while (j < len && /[A-Za-z0-9_-]/.test(value[j])) j++;
				const propName = value.slice(nameStart, j);
				if (propName.length > 2 && !propName.startsWith(fullPrefix)) {
					parts.push(
						value.slice(lastCopy, nameStart),
						`${fullPrefix}${propName.slice(2)}`,
					);
					lastCopy = j;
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
	if (!/[vV][wWhHmM]/.test(value)) return value;
	const parts: string[] = [];
	const len = value.length;
	let lastCopy = 0;
	let i = 0;
	let quote = '';

	while (i < len) {
		const ch = value[i];
		if (quote) {
			if (ch === '\\' && i + 1 < len) {
				i += 2;
				continue;
			}
			if (ch === quote) quote = '';
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			i++;
			continue;
		}
		// Skip url(...) contents completely so URLs containing "100vw" are never rewritten.
		if (
			(ch === 'u' || ch === 'U') &&
			(value[i + 1] === 'r' || value[i + 1] === 'R') &&
			(value[i + 2] === 'l' || value[i + 2] === 'L') &&
			value[i + 3] === '(' &&
			(i === 0 || !/[A-Za-z0-9_-]/.test(value[i - 1]))
		) {
			let j = i + 4;
			let urlQuote = '';
			let depth = 1;
			while (j < len && depth > 0) {
				const c = value[j];
				if (urlQuote) {
					if (c === '\\' && j + 1 < len) {
						j += 2;
						continue;
					}
					if (c === urlQuote) urlQuote = '';
				} else if (c === '"' || c === "'") {
					urlQuote = c;
				} else if (c === '(') {
					depth++;
				} else if (c === ')') {
					depth--;
				}
				j++;
			}
			i = j;
			continue;
		}

		// Match a CSS numeric dimension followed by a viewport unit.
		const isDigit = ch >= '0' && ch <= '9';
		const isLeadingDot =
			ch === '.' && i + 1 < len && value[i + 1] >= '0' && value[i + 1] <= '9';
		if (isDigit || isLeadingDot) {
			const prev = i > 0 ? value[i - 1] : '';
			const prevPrev = i > 1 ? value[i - 2] : '';
			const partOfIdent =
				/[A-Za-z0-9_]/.test(prev) ||
				(prev === '-' && /[A-Za-z0-9_-]/.test(prevPrev));
			if (!partOfIdent) {
				let j = i;
				if (isDigit) {
					while (j < len && value[j] >= '0' && value[j] <= '9') j++;
					if (
						j < len &&
						value[j] === '.' &&
						j + 1 < len &&
						value[j + 1] >= '0' &&
						value[j + 1] <= '9'
					) {
						j++;
						while (j < len && value[j] >= '0' && value[j] <= '9') j++;
					}
				} else {
					j++;
					while (j < len && value[j] >= '0' && value[j] <= '9') j++;
				}
				// Optional scientific notation exponent.
				if (j < len && (value[j] === 'e' || value[j] === 'E')) {
					let k = j + 1;
					if (k < len && (value[k] === '+' || value[k] === '-')) k++;
					if (k < len && value[k] >= '0' && value[k] <= '9') {
						while (k < len && value[k] >= '0' && value[k] <= '9') k++;
						j = k;
					}
				}
				const unitStart = j;
				while (j < len && /[A-Za-z]/.test(value[j])) j++;
				if (j > unitStart && (j >= len || !/[A-Za-z0-9_-]/.test(value[j]))) {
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
	const rules = parseStylesheet(css);
	const imports: string[] = [];
	const keyframes = options.sharedKeyframes ?? new Map<string, string>();
	const fonts = options.sharedFonts ?? new Map<string, string>();
	const htmlClass = options.htmlClass ?? 'stomp-html';
	const bodyClass = options.bodyClass ?? 'stomp-body';
	const resolver = options.resolveUrl ?? defaultResolveUrl;

	// First pass: collect @keyframes, @font-face names, and @import URLs.
	function collectNames(list: CSSRuleNode[]): void {
		for (const rule of list) {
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
					for (const d of rule.declarations) {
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
			}
		}
	}
	collectNames(rules);

	// Second pass: rewrite selectors, URLs, animation names, and font families.
	function emitRules(list: CSSRuleNode[]): string {
		const chunks: string[] = [];
		for (const rule of list) {
			if (rule.type === 'style') {
				const scopedSelector = remapRootSelector(
					rule.selectorText,
					htmlClass,
					bodyClass,
				);
				const scopedDecls = rule.declarations.map((d) => {
					const property = namespaceCustomProps
						? namespaceCustomPropertyName(d.property, prefix)
						: d.property;
					let value = rewriteCssUrls(d.value, options.baseUrl, resolver);
					if (namespaceCustomProps) {
						value = namespaceCustomPropertiesInValue(value, prefix);
					}
					if (scopeViewportUnits) {
						value = scopeViewportUnitsInValue(value);
					}
					if (
						d.property === 'animation' ||
						d.property === 'animation-name' ||
						d.property === '-webkit-animation' ||
						d.property === '-webkit-animation-name'
					) {
						value = rewriteAnimationValue(value, keyframes);
					} else if (d.property === 'font-family') {
						value = rewriteFontFamilyValue(value, fonts);
					}
					return { ...d, property, value };
				});
				chunks.push(
					`${scopedSelector} { ${serializeDeclarations(scopedDecls)} }`,
				);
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
				const scopedDecls = rule.declarations.map((d) => {
					let value = rewriteCssUrls(d.value, options.baseUrl, resolver);
					if (d.property === 'font-family') {
						const family = unquoteFontFamily(value);
						const mapped = fonts.get(family.toLowerCase());
						if (mapped) value = `"${mapped}"`;
					}
					return { ...d, value };
				});
				chunks.push(`@font-face { ${serializeDeclarations(scopedDecls)} }`);
			} else if (rule.block) {
				chunks.push(
					`@${rule.name} ${rule.prelude} { ${emitRules(rule.block)} }`,
				);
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
				chunks.push(`@${rule.name} ${prelude} { ${rawBlock} }`);
			} else {
				chunks.push(`@${rule.name} ${rule.prelude};`);
			}
		}
		return chunks.join('\n');
	}

	const escapedCss = emitRules(rules).replace(/<\/style/gi, '<\\/style');

	return {
		css: escapedCss,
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
		':host { display: block; width: 100%; height: 100%; box-sizing: border-box; contain: layout style paint; isolation: isolate; }',
		`.${rootClass} { all: initial; display: block; width: 100%; height: 100%; box-sizing: border-box; overflow: auto; contain: layout style paint; isolation: isolate; container-type: size; }`,
		`.${htmlClass} { display: block; }`,
		`.${bodyClass} { display: block; }`,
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

export class ScopedStyleEngine {
	readonly instanceId: string;
	private mediaEnv: ViewportMediaEnv;
	private nextSheetId = 1;
	private nextOrder = 1;
	private readonly sheets = new Map<
		number,
		{ scopedCss: string; rules: CompiledRule[] }
	>();

	constructor(instanceId: string, mediaEnv: Partial<ViewportMediaEnv> = {}) {
		this.instanceId = instanceId;
		this.mediaEnv = { ...DEFAULT_MEDIA_ENV, ...mediaEnv };
	}

	setMediaEnv(env: Partial<ViewportMediaEnv>): void {
		this.mediaEnv = { ...this.mediaEnv, ...env };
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

		this.sheets.set(sheetId, { scopedCss: scoped.css, rules: compiled });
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

	getMatchedRules(element: VirtualElement): MatchedRule[] {
		const matched: MatchedRule[] = [];
		for (const entry of this.sheets.values()) {
			for (const rule of entry.rules) {
				if (rule.media && !evaluateMediaQuery(rule.media, this.mediaEnv)) {
					continue;
				}
				let bestSpec: Specificity | null = null;
				for (const sel of rule.parsedSelectors) {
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
	}
}
