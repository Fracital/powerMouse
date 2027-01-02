// Virtual CSSOM (CSSStyleDeclaration, CSSRule, CSSStyleRule, CSSMediaRule,
// CSSStyleSheet, CSS namespace, MediaQueryList, FontFace, FontFaceSet) and
// Observers (IntersectionObserver, ResizeObserver, PerformanceObserver) for
// isolated Stomp VirtualDOM execution. Zero side effects on import.

import {
	evaluateMediaQuery,
	parseDeclarations,
	parseStylesheet,
	type CSSAtRuleNode,
	type CSSRuleNode,
	type CSSStyleRuleNode,
	type MediaQueryEnv,
	type ViewportMediaEnv,
} from './ScopedCSS';
import {
	VirtualEvent,
	VirtualEventTarget,
	type VirtualDOMRect,
	type VirtualElement,
} from './VirtualDOM';

// ---------------------------------------------------------------------------
// Helpers: CSS property name normalization and rect math
// ---------------------------------------------------------------------------

function hasVendorPrefix(kebab: string): boolean {
	const c0 = kebab.charCodeAt(0);
	if (c0 === 119) return kebab.startsWith('webkit-');
	if (c0 === 109) return kebab.startsWith('moz-') || kebab.startsWith('ms-');
	if (c0 === 111) return kebab.charCodeAt(1) === 45;
	return false;
}
const MAX_CSS_NAME_CACHE_SIZE = 512;
const camelToKebabCache = new Map<string, string>();
const kebabToCamelCache = new Map<string, string>();

function fastCssPropName(prop: string): string {
	switch (prop) {
		case 'display':
		case 'position':
		case 'top':
		case 'left':
		case 'right':
		case 'bottom':
		case 'width':
		case 'height':
		case 'min-width':
		case 'max-width':
		case 'min-height':
		case 'max-height':
		case 'margin':
		case 'margin-top':
		case 'margin-right':
		case 'margin-bottom':
		case 'margin-left':
		case 'padding':
		case 'padding-top':
		case 'padding-right':
		case 'padding-bottom':
		case 'padding-left':
		case 'color':
		case 'background':
		case 'background-color':
		case 'border':
		case 'border-radius':
		case 'font':
		case 'font-size':
		case 'font-weight':
		case 'font-family':
		case 'line-height':
		case 'text-align':
		case 'opacity':
		case 'visibility':
		case 'overflow':
		case 'overflow-x':
		case 'overflow-y':
		case 'z-index':
		case 'flex':
		case 'flex-direction':
		case 'align-items':
		case 'justify-content':
		case 'gap':
		case 'transform':
		case 'transition':
		case 'cursor':
		case 'pointer-events':
		case 'box-sizing':
			return prop;
		default:
			return prop.toLowerCase();
	}
}

function normalizeCssPropertyName(property: string): string {
	const name = String(property);
	if (name.charCodeAt(0) === 45 && name.charCodeAt(1) === 45) return name;
	return name.toLowerCase();
}

export function camelToKebabCSS(name: string): string {
	if (name.charCodeAt(0) === 45 && name.charCodeAt(1) === 45) return name;
	if (name === 'cssFloat') return 'float';
	const cached = camelToKebabCache.get(name);
	if (cached !== undefined) return cached;
	const len = name.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const c = name.charCodeAt(i);
		if (c >= 65 && c <= 90) {
			out += name.slice(start, i) + '-' + String.fromCharCode(c + 32);
			start = i + 1;
		}
	}
	const kebab =
		start === 0 ? name : start < len ? out + name.slice(start) : out;
	const result =
		name.charCodeAt(0) !== 45 &&
		name.indexOf('-') === -1 &&
		hasVendorPrefix(kebab)
			? `-${kebab}`
			: kebab;
	if (name.length <= 128) {
		if (camelToKebabCache.size >= MAX_CSS_NAME_CACHE_SIZE) {
			camelToKebabCache.clear();
		}
		camelToKebabCache.set(name, result);
	}
	return result;
}

export function kebabToCamelCSS(name: string): string {
	if (name.charCodeAt(0) === 45 && name.charCodeAt(1) === 45) return name;
	if (name === 'float') return 'cssFloat';
	const cached = kebabToCamelCache.get(name);
	if (cached !== undefined) return cached;
	const trimmed = name.startsWith('-ms-') ? name.slice(1) : name;
	const len = trimmed.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		if (trimmed.charCodeAt(i) === 45 && i + 1 < len) {
			const nc = trimmed.charCodeAt(i + 1);
			if (nc >= 97 && nc <= 122) {
				if (i > start) out += trimmed.slice(start, i);
				out += String.fromCharCode(nc - 32);
				start = i + 2;
				i++;
			}
		}
	}
	const result =
		start === 0 ? trimmed : start < len ? out + trimmed.slice(start) : out;
	if (name.length <= 128) {
		if (kebabToCamelCache.size >= MAX_CSS_NAME_CACHE_SIZE) {
			kebabToCamelCache.clear();
		}
		kebabToCamelCache.set(name, result);
	}
	return result;
}

function makeRect(
	x: number,
	y: number,
	width: number,
	height: number,
): VirtualDOMRect {
	const w = Number.isFinite(width) ? Math.max(0, width) : 0;
	const h = Number.isFinite(height) ? Math.max(0, height) : 0;
	return Object.freeze({
		x,
		y,
		width: w,
		height: h,
		top: y,
		left: x,
		right: x + w,
		bottom: y + h,
	});
}

const ZERO_RECT: VirtualDOMRect = makeRect(0, 0, 0, 0);

function zeroRect(): VirtualDOMRect {
	return ZERO_RECT;
}

function intersectRects(a: VirtualDOMRect, b: VirtualDOMRect): VirtualDOMRect {
	const left = Math.max(a.left, b.left);
	const top = Math.max(a.top, b.top);
	const right = Math.min(a.right, b.right);
	const bottom = Math.min(a.bottom, b.bottom);
	if (right < left || bottom < top) {
		return zeroRect();
	}
	return makeRect(left, top, right - left, bottom - top);
}

function rectsOverlapOrTouch(a: VirtualDOMRect, b: VirtualDOMRect): boolean {
	return (
		a.left <= b.right &&
		a.right >= b.left &&
		a.top <= b.bottom &&
		a.bottom >= b.top
	);
}

function nowMs(): number {
	return typeof performance !== 'undefined' &&
		typeof performance.now === 'function'
		? performance.now()
		: Date.now();
}

// ---------------------------------------------------------------------------
// VirtualCSSStyleDeclaration (with camelCase / kebab-case Proxy support)
// ---------------------------------------------------------------------------

function isArrayIndexProp(prop: string): boolean {
	const len = prop.length;
	if (len === 0) return false;
	const c0 = prop.charCodeAt(0);
	if (c0 < 48 || c0 > 57) return false;
	if (c0 === 48) return len === 1;
	for (let i = 1; i < len; i++) {
		const c = prop.charCodeAt(i);
		if (c < 48 || c > 57) return false;
	}
	return true;
}

interface StoredCSSProperty {
	value: string;
	priority: string;
}

function isStyleDeclMethodOrProp(prop: string): boolean {
	switch (prop) {
		case 'cssText':
		case 'length':
		case 'parentRule':
		case 'cssFloat':
		case 'item':
		case 'getPropertyValue':
		case 'getPropertyPriority':
		case 'setProperty':
		case 'removeProperty':
		case 'constructor':
			return true;
		default:
			return false;
	}
}

const IMPORTANT_VALUE_END_RE = /!\s*important$/i;

export class VirtualCSSStyleDeclaration {
	private _props = new Map<string, StoredCSSProperty>();
	private _parentRule: VirtualCSSRule | null;
	private _onChange: (() => void) | null;

	[index: number]: string;
	[property: string]: unknown;

	constructor(
		parentRule: VirtualCSSRule | null = null,
		initialCssText = '',
		onChange: (() => void) | null = null,
		initialDeclarations?: ReadonlyArray<{
			property: string;
			value: string;
			important: boolean;
		}>,
	) {
		this._parentRule = parentRule;
		this._onChange = onChange;
		if (initialDeclarations && initialDeclarations.length > 0) {
			this._setParsedDeclarations(initialDeclarations);
		} else if (initialCssText) {
			this._applyCssText(initialCssText, false);
		}

		return new Proxy(this, {
			get(target, prop, _receiver) {
				if (typeof prop === 'symbol') {
					const val = Reflect.get(target, prop, target);
					return typeof val === 'function' ? val.bind(target) : val;
				}
				if (prop.startsWith('_') || isStyleDeclMethodOrProp(prop)) {
					const val = Reflect.get(target, prop, target);
					return typeof val === 'function' ? val.bind(target) : val;
				}
				if (isArrayIndexProp(prop)) {
					const idx = Number(prop);
					return idx < target.length ? target.item(idx) : undefined;
				}
				const kebab = camelToKebabCSS(prop);
				return target.getPropertyValue(kebab);
			},
			set(target, prop, value, _receiver) {
				if (typeof prop === 'symbol') {
					return Reflect.set(target, prop, value, target);
				}
				if (prop.startsWith('_') || prop === 'cssText' || prop === 'cssFloat') {
					return Reflect.set(target, prop, value, target);
				}
				if (prop === 'length' || prop === 'parentRule') {
					return false;
				}
				const kebab = camelToKebabCSS(prop);
				if (value === null || value === undefined || value === '') {
					target.removeProperty(kebab);
				} else {
					const raw = String(value).trim();
					const rLen = raw.length;
					if (
						rLen >= 10 &&
						raw.charCodeAt(rLen - 10) === 33 &&
						(raw.charCodeAt(rLen - 9) | 32) === 105 &&
						(raw.charCodeAt(rLen - 8) | 32) === 109 &&
						(raw.charCodeAt(rLen - 7) | 32) === 112 &&
						(raw.charCodeAt(rLen - 6) | 32) === 111 &&
						(raw.charCodeAt(rLen - 5) | 32) === 114 &&
						(raw.charCodeAt(rLen - 4) | 32) === 116 &&
						(raw.charCodeAt(rLen - 3) | 32) === 97 &&
						(raw.charCodeAt(rLen - 2) | 32) === 110 &&
						(raw.charCodeAt(rLen - 1) | 32) === 116
					) {
						let end = rLen - 10;
						while (end > 0) {
							const c = raw.charCodeAt(end - 1);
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
						target.setProperty(kebab, raw.slice(0, end), 'important');
					} else {
						target.setProperty(kebab, raw);
					}
				}
				return true;
			},
			has(target, prop) {
				if (typeof prop === 'symbol') return Reflect.has(target, prop);
				if (isStyleDeclMethodOrProp(prop)) return true;
				if (isArrayIndexProp(prop)) {
					return Number(prop) < target.length;
				}
				return target._props.has(camelToKebabCSS(prop));
			},
			ownKeys(target) {
				const keys: string[] = [];
				for (let i = 0; i < target._props.size; i++) {
					keys.push(String(i));
				}
				for (const name of target._props.keys()) {
					keys.push(kebabToCamelCSS(name));
				}
				return keys;
			},
		});
	}

	get [Symbol.toStringTag](): string {
		return 'CSSStyleDeclaration';
	}

	get parentRule(): VirtualCSSRule | null {
		return this._parentRule;
	}

	get length(): number {
		return this._props.size;
	}

	get cssFloat(): string {
		return this.getPropertyValue('float');
	}

	set cssFloat(value: string) {
		if (!value) {
			this.removeProperty('float');
		} else {
			this.setProperty('float', String(value));
		}
	}

	get cssText(): string {
		let out = '';
		for (const [prop, entry] of this._props) {
			if (out !== '') out += ' ';
			out += prop + ': ' + entry.value;
			if (entry.priority === 'important') out += ' !important';
			out += ';';
		}
		return out;
	}

	set cssText(value: string) {
		this._applyCssText(String(value ?? ''), true);
	}

	private _applyCssText(text: string, notify: boolean): void {
		this._props.clear();
		const decls = parseDeclarations(text);
		for (const decl of decls) {
			if (!decl.property || !decl.value) continue;
			const prop = decl.property;
			const key =
				prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45
					? prop
					: fastCssPropName(prop);
			const existing = this._props.get(key);
			if (existing?.priority === 'important' && !decl.important) {
				continue;
			}
			this._props.set(key, {
				value: decl.value,
				priority: decl.important ? 'important' : '',
			});
		}
		if (notify && this._onChange) this._onChange();
	}

	item(index: number): string {
		const idx = Math.trunc(Number(index));
		if (!Number.isInteger(idx) || idx < 0 || idx >= this._props.size) return '';
		let i = 0;
		for (const key of this._props.keys()) {
			if (i === idx) return key;
			i++;
		}
		return '';
	}

	getPropertyValue(property: string): string {
		const key = normalizeCssPropertyName(property);
		return this._props.get(key)?.value ?? '';
	}

	getPropertyPriority(property: string): string {
		const key = normalizeCssPropertyName(property);
		return this._props.get(key)?.priority ?? '';
	}

	setProperty(property: string, value: string | null, priority = ''): void {
		const key = normalizeCssPropertyName(property);
		if (!key) return;
		const trimmed =
			value === null || value === undefined ? '' : String(value).trim();
		if (trimmed === '') {
			this.removeProperty(key);
			return;
		}
		if (
			trimmed.length >= 10 &&
			trimmed.includes('!') &&
			IMPORTANT_VALUE_END_RE.test(trimmed)
		) {
			return;
		}
		let normPriority = '';
		if (priority !== null && priority !== undefined && priority !== '') {
			const rawPriority = String(priority);
			if (rawPriority === 'important') {
				normPriority = 'important';
			} else if (rawPriority.length === 9) {
				if (rawPriority.toLowerCase() === 'important') {
					normPriority = 'important';
				} else {
					return;
				}
			} else {
				return;
			}
		}
		this._props.set(key, {
			value: trimmed,
			priority: normPriority,
		});
		if (this._onChange) this._onChange();
	}

	/** @internal */
	_setParsedDeclarations(
		declarations: ReadonlyArray<{
			property: string;
			value: string;
			important: boolean;
		}>,
	): void {
		const props = this._props;
		for (let i = 0; i < declarations.length; i++) {
			const decl = declarations[i];
			const val = decl.value;
			if (!val) continue;
			const prop = decl.property;
			const key =
				prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45
					? prop
					: fastCssPropName(prop);
			const existing = props.get(key);
			if (existing?.priority === 'important' && !decl.important) {
				continue;
			}
			props.set(key, {
				value: val,
				priority: decl.important ? 'important' : '',
			});
		}
	}

	removeProperty(property: string): string {
		const key = normalizeCssPropertyName(property);
		const existing = this._props.get(key);
		if (!existing) return '';
		this._props.delete(key);
		if (this._onChange) this._onChange();
		return existing.value;
	}

	*[Symbol.iterator](): IterableIterator<string> {
		for (const key of this._props.keys()) {
			yield key;
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualMediaList
// ---------------------------------------------------------------------------

export class VirtualMediaList {
	get [Symbol.toStringTag](): string {
		return 'MediaList';
	}
	private _items: string[] = [];
	private _onMutate?: () => void;

	constructor(mediaText = '', onMutate?: () => void) {
		this.mediaText = mediaText;
		this._onMutate = onMutate;
	}

	get length(): number {
		return this._items.length;
	}

	get mediaText(): string {
		const items = this._items;
		if (items.length === 0) return '';
		let out = items[0];
		for (let i = 1; i < items.length; i++) out += ', ' + items[i];
		return out;
	}

	set mediaText(value: string) {
		const s = String(value ?? '');
		const out: string[] = [];
		const len = s.length;
		let pos = 0;
		while (pos <= len) {
			let comma = s.indexOf(',', pos);
			if (comma === -1) comma = len;
			const item = s.slice(pos, comma).trim();
			if (item.length > 0) out.push(item);
			pos = comma + 1;
		}
		this._items = out;
		this._onMutate?.();
	}

	item(index: number): string | null {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : -1;
		return idx >= 0 && idx < this._items.length ? this._items[idx] : null;
	}

	appendMedium(medium: string): void {
		const clean = String(medium).trim();
		if (!clean) return;
		if (!this._items.includes(clean)) {
			this._items.push(clean);
			this._onMutate?.();
		}
	}

	deleteMedium(medium: string): void {
		const clean = String(medium).trim();
		const idx = this._items.indexOf(clean);
		if (idx === -1) {
			throw new DOMException(
				`Failed to execute 'deleteMedium' on 'MediaList': Failed to delete '${clean}'.`,
				'NotFoundError',
			);
		}
		this._items.splice(idx, 1);
		this._onMutate?.();
	}

	toString(): string {
		return this.mediaText;
	}

	*[Symbol.iterator](): IterableIterator<string> {
		for (const item of this._items) {
			yield item;
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualCSSRule, VirtualCSSStyleRule, VirtualCSSMediaRule, VirtualCSSStyleSheet
// ---------------------------------------------------------------------------

function assertRuleIndex(
	index: number,
	len: number,
	allowEnd: boolean,
): number {
	const raw = Number(index);
	const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
	const max = allowEnd ? len : len - 1;
	if (!Number.isFinite(idx) || idx < 0 || idx > max) {
		throw new DOMException(
			`Index ${raw} out of bounds (0..${max})`,
			'IndexSizeError',
		);
	}
	return idx;
}

export interface VirtualCSSRuleList extends Array<VirtualCSSRule> {
	item(index: number): VirtualCSSRule | null;
}

function createRuleList(): VirtualCSSRuleList {
	const list = [] as unknown as VirtualCSSRuleList;
	Object.defineProperty(list, 'item', {
		value(index: number): VirtualCSSRule | null {
			const idx = Math.trunc(Number(index));
			if (!Number.isFinite(idx) || idx < 0 || idx >= list.length) {
				return null;
			}
			return list[idx];
		},
		writable: true,
		configurable: true,
		enumerable: false,
	});
	return list;
}

export abstract class VirtualCSSRule {
	get [Symbol.toStringTag](): string {
		return 'CSSRule';
	}
	static readonly STYLE_RULE = 1;
	static readonly CHARSET_RULE = 2;
	static readonly IMPORT_RULE = 3;
	static readonly MEDIA_RULE = 4;
	static readonly FONT_FACE_RULE = 5;
	static readonly PAGE_RULE = 6;
	static readonly KEYFRAMES_RULE = 7;
	static readonly KEYFRAME_RULE = 8;
	static readonly NAMESPACE_RULE = 10;
	static readonly SUPPORTS_RULE = 12;

	abstract readonly type: number;
	parentRule: VirtualCSSRule | null = null;
	parentStyleSheet: VirtualCSSStyleSheet | null = null;

	abstract get cssText(): string;
}

export class VirtualCSSStyleRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSStyleRule';
	}
	readonly type = VirtualCSSRule.STYLE_RULE;
	selectorText: string;
	readonly style: VirtualCSSStyleDeclaration;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(
		selectorText = '',
		styleText = '',
		initialDeclarations?: ReadonlyArray<{
			property: string;
			value: string;
			important: boolean;
		}>,
	) {
		super();
		this.selectorText = selectorText.trim();
		this.style = new VirtualCSSStyleDeclaration(
			this,
			styleText,
			() => {
				this.parentStyleSheet?._notifyMutated?.();
			},
			initialDeclarations,
		);
	}

	get cssText(): string {
		const declText = this.style.cssText;
		const rules = this.cssRules;
		let nestedText = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) nestedText += ' ';
			nestedText += rules[i].cssText;
		}
		const body =
			declText && nestedText
				? `${declText} ${nestedText}`
				: declText || nestedText;
		return body
			? `${this.selectorText} { ${body} }`
			: `${this.selectorText} {}`;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		this.cssRules.splice(idx, 0, parsed);
		this.parentStyleSheet?._notifyMutated();
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentRule = null;
		removed.parentStyleSheet = null;
		this.parentStyleSheet?._notifyMutated();
	}
}

export class VirtualCSSMediaRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSMediaRule';
	}
	readonly type = VirtualCSSRule.MEDIA_RULE;
	readonly media: VirtualMediaList;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(conditionText = '', rules: VirtualCSSRule[] = []) {
		super();
		this.media = new VirtualMediaList(conditionText, () => {
			this.parentStyleSheet?._notifyMutated?.();
		});
		for (const r of rules) {
			r.parentRule = this;
			this.cssRules.push(r);
		}
	}

	get conditionText(): string {
		return this.media.mediaText;
	}

	set conditionText(value: string) {
		this.media.mediaText = String(value ?? '');
	}

	get cssText(): string {
		const rules = this.cssRules;
		let inner = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) inner += ' ';
			inner += rules[i].cssText;
		}
		return inner
			? `@media ${this.conditionText} { ${inner} }`
			: `@media ${this.conditionText} {}`;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		if (parsed.type === VirtualCSSRule.IMPORT_RULE) {
			throw new DOMException(
				"Failed to execute 'insertRule' on 'CSSMediaRule': Failed to insert the rule.",
				'HierarchyRequestError',
			);
		}
		this.cssRules.splice(idx, 0, parsed);
		this.parentStyleSheet?._notifyMutated();
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentRule = null;
		removed.parentStyleSheet = null;
		this.parentStyleSheet?._notifyMutated();
	}
}

export class VirtualCSSSupportsRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSSupportsRule';
	}
	readonly type = VirtualCSSRule.SUPPORTS_RULE;
	readonly conditionText: string;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(conditionText = '', rules: VirtualCSSRule[] = []) {
		super();
		this.conditionText = String(conditionText).trim();
		for (const r of rules) {
			r.parentRule = this;
			this.cssRules.push(r);
		}
	}

	get cssText(): string {
		const rules = this.cssRules;
		let inner = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) inner += ' ';
			inner += rules[i].cssText;
		}
		return inner
			? `@supports ${this.conditionText} { ${inner} }`
			: `@supports ${this.conditionText} {}`;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		this.cssRules.splice(idx, 0, parsed);
		this.parentStyleSheet?._notifyMutated();
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentRule = null;
		removed.parentStyleSheet = null;
		this.parentStyleSheet?._notifyMutated();
	}
}

export class VirtualCSSLayerBlockRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSLayerBlockRule';
	}
	readonly type = 0;
	readonly name: string;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(name = '', rules: VirtualCSSRule[] = []) {
		super();
		this.name = String(name).trim();
		for (const r of rules) {
			r.parentRule = this;
			this.cssRules.push(r);
		}
	}

	get cssText(): string {
		const rules = this.cssRules;
		let inner = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) inner += ' ';
			inner += rules[i].cssText;
		}
		const head = this.name ? `@layer ${this.name}` : '@layer';
		return inner ? `${head} { ${inner} }` : `${head} {}`;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		this.cssRules.splice(idx, 0, parsed);
		this.parentStyleSheet?._notifyMutated();
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentRule = null;
		removed.parentStyleSheet = null;
		this.parentStyleSheet?._notifyMutated();
	}
}

export class VirtualCSSLayerStatementRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSLayerStatementRule';
	}
	readonly type = 0;
	readonly nameList: string[];

	constructor(prelude = '') {
		super();
		const names: string[] = [];
		const text = String(prelude);
		const len = text.length;
		let start = 0;
		while (start < len) {
			const comma = text.indexOf(',', start);
			let s = start;
			let e = comma === -1 ? len : comma;
			while (s < e) {
				const c = text.charCodeAt(s);
				if (c !== 32 && (c < 9 || c > 13)) break;
				s++;
			}
			while (e > s) {
				const c = text.charCodeAt(e - 1);
				if (c !== 32 && (c < 9 || c > 13)) break;
				e--;
			}
			if (e > s) names.push(text.slice(s, e));
			if (comma === -1) break;
			start = comma + 1;
		}
		this.nameList = names;
	}

	get cssText(): string {
		const names = this.nameList;
		if (names.length === 0) return '@layer;';
		let out = names[0];
		for (let i = 1; i < names.length; i++) out += ', ' + names[i];
		return `@layer ${out};`;
	}
}

export class VirtualCSSContainerRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSContainerRule';
	}
	readonly type = 0;
	readonly conditionText: string;
	readonly containerName: string;
	readonly containerQuery: string;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(conditionText = '', rules: VirtualCSSRule[] = []) {
		super();
		const trimmed = String(conditionText).trim();
		this.conditionText = trimmed;
		const parenIdx = trimmed.indexOf('(');
		if (parenIdx > 0) {
			this.containerName = trimmed.slice(0, parenIdx).trim();
			this.containerQuery = trimmed.slice(parenIdx).trim();
		} else {
			this.containerName = '';
			this.containerQuery = trimmed;
		}
		for (const r of rules) {
			r.parentRule = this;
			this.cssRules.push(r);
		}
	}

	get cssText(): string {
		const rules = this.cssRules;
		let inner = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) inner += ' ';
			inner += rules[i].cssText;
		}
		return inner
			? `@container ${this.conditionText} { ${inner} }`
			: `@container ${this.conditionText} {}`;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		this.cssRules.splice(idx, 0, parsed);
		this.parentStyleSheet?._notifyMutated();
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentRule = null;
		removed.parentStyleSheet = null;
		this.parentStyleSheet?._notifyMutated();
	}
}

export class VirtualCSSKeyframeRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSKeyframeRule';
	}
	readonly type = VirtualCSSRule.KEYFRAME_RULE;
	private _keyText: string;
	readonly style: VirtualCSSStyleDeclaration;

	constructor(keyText = '', styleText = '') {
		super();
		this._keyText = String(keyText).trim();
		this.style = new VirtualCSSStyleDeclaration(this, styleText, () => {
			this.parentStyleSheet?._notifyMutated?.();
		});
	}

	get keyText(): string {
		return this._keyText;
	}

	set keyText(value: string) {
		this._keyText = String(value).trim();
		this.parentStyleSheet?._notifyMutated?.();
	}

	get cssText(): string {
		const declText = this.style.cssText;
		return declText
			? `${this._keyText} { ${declText} }`
			: `${this._keyText} {}`;
	}
}

function toKeyframeRule(
	rule: VirtualCSSRule,
	parent: VirtualCSSKeyframesRule,
): VirtualCSSRule {
	if (rule instanceof VirtualCSSKeyframeRule) {
		rule.parentRule = parent;
		rule.parentStyleSheet = parent.parentStyleSheet;
		return rule;
	}
	if (rule instanceof VirtualCSSStyleRule) {
		const kf = new VirtualCSSKeyframeRule(
			rule.selectorText,
			rule.style.cssText,
		);
		kf.parentRule = parent;
		kf.parentStyleSheet = parent.parentStyleSheet;
		return kf;
	}
	rule.parentRule = parent;
	return rule;
}

export class VirtualCSSKeyframesRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSKeyframesRule';
	}
	readonly type = VirtualCSSRule.KEYFRAMES_RULE;
	name: string;
	readonly cssRules: VirtualCSSRuleList = createRuleList();

	constructor(name = '', rules: VirtualCSSRule[] = []) {
		super();
		this.name = String(name).trim();
		for (const r of rules) {
			this.cssRules.push(toKeyframeRule(r, this));
		}
	}

	get cssText(): string {
		const rules = this.cssRules;
		let inner = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) inner += ' ';
			inner += rules[i].cssText;
		}
		return inner
			? `@keyframes ${this.name} { ${inner} }`
			: `@keyframes ${this.name} {}`;
	}

	appendRule(rule: string): void {
		const parsed = parseSingleRule(rule, this.parentStyleSheet, this);
		this.cssRules.push(toKeyframeRule(parsed, this));
		this.parentStyleSheet?._notifyMutated();
	}

	deleteRule(select: string): void {
		const key = String(select).trim();
		for (let i = this.cssRules.length - 1; i >= 0; i--) {
			const r = this.cssRules[i];
			const ruleKey =
				r instanceof VirtualCSSKeyframeRule
					? r.keyText
					: (r as VirtualCSSStyleRule).selectorText;
			if (ruleKey === key) {
				this.cssRules.splice(i, 1);
				r.parentRule = null;
				r.parentStyleSheet = null;
				this.parentStyleSheet?._notifyMutated();
				return;
			}
		}
	}

	findRule(select: string): VirtualCSSRule | null {
		const key = String(select).trim();
		for (let i = this.cssRules.length - 1; i >= 0; i--) {
			const r = this.cssRules[i];
			const ruleKey =
				r instanceof VirtualCSSKeyframeRule
					? r.keyText
					: (r as VirtualCSSStyleRule).selectorText;
			if (ruleKey === key) return r;
		}
		return null;
	}
}

const IMPORT_PRELUDE_RE =
	/^(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')([\s\S]*)$/i;
const IMPORT_LAYER_RE = /^layer(?:\(\s*([^)]*)\s*\))?(?:\s+|$)/i;
const IMPORT_SUPPORTS_RE = /^supports\(\s*([\s\S]*?)\s*\)(?:\s+|$)/i;

export class VirtualCSSImportRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSImportRule';
	}
	readonly type = VirtualCSSRule.IMPORT_RULE;
	readonly href: string;
	readonly media: VirtualMediaList;
	readonly layerName: string | null;
	readonly supportsText: string | null;
	styleSheet: VirtualCSSStyleSheet | null = null;

	constructor(prelude = '') {
		super();
		const trimmed = String(prelude).trim();
		const m = IMPORT_PRELUDE_RE.exec(trimmed);
		this.href = m ? (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '') : '';
		let rest = m ? m[6].trim() : '';
		let layerName: string | null = null;
		let supportsText: string | null = null;
		const layerMatch =
			rest.length >= 5 && (rest.charCodeAt(0) | 32) === 108
				? IMPORT_LAYER_RE.exec(rest)
				: null;
		if (layerMatch) {
			layerName = (layerMatch[1] ?? '').trim();
			rest = rest.slice(layerMatch[0].length).trim();
		}
		const supportsMatch =
			rest.length >= 10 && (rest.charCodeAt(0) | 32) === 115
				? IMPORT_SUPPORTS_RE.exec(rest)
				: null;
		if (supportsMatch) {
			supportsText = supportsMatch[1].trim();
			rest = rest.slice(supportsMatch[0].length).trim();
		}
		this.layerName = layerName;
		this.supportsText = supportsText;
		this.media = new VirtualMediaList(rest);
	}

	get cssText(): string {
		let out = `@import url("${this.href}")`;
		if (this.layerName !== null) {
			out += this.layerName ? ` layer(${this.layerName})` : ' layer';
		}
		if (this.supportsText !== null) {
			out += ` supports(${this.supportsText})`;
		}
		const mt = this.media.mediaText;
		if (mt) out += ` ${mt}`;
		return `${out};`;
	}
}

export class VirtualCSSGenericRule extends VirtualCSSRule {
	override get [Symbol.toStringTag](): string {
		return 'CSSRule';
	}
	readonly type: number;
	private _cssText: string;

	constructor(type: number, cssText: string) {
		super();
		this.type = type;
		this._cssText = cssText;
	}

	get cssText(): string {
		return this._cssText;
	}
}

function astNodeToVirtualRule(
	node: CSSRuleNode,
	sheet: VirtualCSSStyleSheet | null,
	parentRule: VirtualCSSRule | null,
): VirtualCSSRule {
	if (node.type === 'style') {
		const styleNode = node as CSSStyleRuleNode;
		const rule = new VirtualCSSStyleRule(
			styleNode.selectorText,
			'',
			styleNode.declarations,
		);
		if (styleNode.nestedRules) {
			for (const child of styleNode.nestedRules) {
				rule.cssRules.push(astNodeToVirtualRule(child, sheet, rule));
			}
		}
		rule.parentStyleSheet = sheet;
		rule.parentRule = parentRule;
		return rule;
	}

	const atNode = node as CSSAtRuleNode;
	const lowerName = atNode.name.toLowerCase();
	if (lowerName === 'media') {
		const mediaRule = new VirtualCSSMediaRule(atNode.prelude);
		mediaRule.parentStyleSheet = sheet;
		mediaRule.parentRule = parentRule;
		if (atNode.block) {
			for (const child of atNode.block) {
				mediaRule.cssRules.push(astNodeToVirtualRule(child, sheet, mediaRule));
			}
		}
		return mediaRule;
	}

	if (lowerName === 'supports') {
		const supportsRule = new VirtualCSSSupportsRule(atNode.prelude);
		supportsRule.parentStyleSheet = sheet;
		supportsRule.parentRule = parentRule;
		if (atNode.block) {
			for (const child of atNode.block) {
				supportsRule.cssRules.push(
					astNodeToVirtualRule(child, sheet, supportsRule),
				);
			}
		}
		return supportsRule;
	}

	if (lowerName === 'layer' && atNode.block !== null) {
		const layerRule = new VirtualCSSLayerBlockRule(atNode.prelude);
		layerRule.parentStyleSheet = sheet;
		layerRule.parentRule = parentRule;
		for (const child of atNode.block) {
			layerRule.cssRules.push(astNodeToVirtualRule(child, sheet, layerRule));
		}
		return layerRule;
	}

	if (lowerName === 'layer') {
		const layerStmt = new VirtualCSSLayerStatementRule(atNode.prelude);
		layerStmt.parentStyleSheet = sheet;
		layerStmt.parentRule = parentRule;
		return layerStmt;
	}

	if (lowerName === 'container') {
		const containerRule = new VirtualCSSContainerRule(atNode.prelude);
		containerRule.parentStyleSheet = sheet;
		containerRule.parentRule = parentRule;
		if (atNode.block) {
			for (const child of atNode.block) {
				containerRule.cssRules.push(
					astNodeToVirtualRule(child, sheet, containerRule),
				);
			}
		}
		return containerRule;
	}

	if (lowerName === 'keyframes') {
		const keyframesRule = new VirtualCSSKeyframesRule(atNode.prelude);
		keyframesRule.parentStyleSheet = sheet;
		keyframesRule.parentRule = parentRule;
		const kfNodes =
			atNode.block ?? (atNode.rawBlock ? parseStylesheet(atNode.rawBlock) : []);
		for (const child of kfNodes) {
			keyframesRule.cssRules.push(
				toKeyframeRule(
					astNodeToVirtualRule(child, sheet, keyframesRule),
					keyframesRule,
				),
			);
		}
		return keyframesRule;
	}

	if (lowerName === 'import') {
		const importRule = new VirtualCSSImportRule(atNode.prelude);
		importRule.parentStyleSheet = sheet;
		importRule.parentRule = parentRule;
		return importRule;
	}

	let typeCode: number = 0;
	if (lowerName === 'import') typeCode = VirtualCSSRule.IMPORT_RULE;
	else if (lowerName === 'font-face') typeCode = VirtualCSSRule.FONT_FACE_RULE;
	else if (lowerName === 'keyframes') typeCode = VirtualCSSRule.KEYFRAMES_RULE;
	else if (lowerName === 'page') typeCode = VirtualCSSRule.PAGE_RULE;
	else if (lowerName === 'namespace') typeCode = VirtualCSSRule.NAMESPACE_RULE;
	else if (lowerName === 'charset') typeCode = VirtualCSSRule.CHARSET_RULE;

	let text = `@${atNode.name}`;
	if (atNode.prelude) text += ` ${atNode.prelude}`;
	if (atNode.rawBlock !== null) {
		text += ` { ${atNode.rawBlock.trim()} }`;
	} else if (atNode.declarations !== null) {
		const decls = atNode.declarations;
		let declStr = '';
		for (let i = 0; i < decls.length; i++) {
			const d = decls[i];
			if (i > 0) declStr += ' ';
			declStr += d.important
				? `${d.property}: ${d.value} !important;`
				: `${d.property}: ${d.value};`;
		}
		text += ` { ${declStr} }`;
	} else if (atNode.block !== null) {
		const block = atNode.block;
		let inner = '';
		for (let i = 0; i < block.length; i++) {
			if (i > 0) inner += ' ';
			inner += astNodeToVirtualRule(block[i], sheet, parentRule).cssText;
		}
		text += ` { ${inner} }`;
	} else {
		text += ';';
	}

	const generic = new VirtualCSSGenericRule(typeCode, text);
	generic.parentStyleSheet = sheet;
	generic.parentRule = parentRule;
	return generic;
}

function parseSingleRule(
	ruleText: string,
	sheet: VirtualCSSStyleSheet | null,
	parentRule: VirtualCSSRule | null,
): VirtualCSSRule {
	const raw = String(ruleText);
	const ast = parseStylesheet(raw);
	if (ast.length !== 1) {
		throw new DOMException(`Failed to parse CSS rule: ${raw}`, 'SyntaxError');
	}
	return astNodeToVirtualRule(ast[0], sheet, parentRule);
}

export interface VirtualCSSStyleSheetInit {
	baseURL?: string | null;
	media?: string | VirtualMediaList;
	disabled?: boolean;
	title?: string | null;
	href?: string | null;
	ownerRule?: VirtualCSSRule | null;
}

export class VirtualCSSStyleSheet {
	get [Symbol.toStringTag](): string {
		return 'CSSStyleSheet';
	}
	readonly type = 'text/css';
	readonly cssRules: VirtualCSSRuleList = createRuleList();
	disabled: boolean;
	readonly href: string | null;
	readonly media: VirtualMediaList;
	readonly title: string | null;
	readonly ownerRule: VirtualCSSRule | null;
	readonly baseURL: string | null;
	_rawCssText: string | null = null;

	constructor(options?: VirtualCSSStyleSheetInit | null) {
		this.disabled = Boolean(options?.disabled);
		this.href = options?.href ?? null;
		this.title = options?.title ?? null;
		this.ownerRule = options?.ownerRule ?? null;
		this.baseURL = options?.baseURL ?? null;
		const media = options?.media;
		if (media instanceof VirtualMediaList) {
			this.media = media;
		} else {
			this.media = new VirtualMediaList(media ?? '');
		}
	}

	_notifyMutated(): void {
		this._rawCssText = null;
	}

	get rules(): VirtualCSSRule[] {
		return this.cssRules;
	}

	insertRule(rule: string, index = 0): number {
		const idx = assertRuleIndex(index, this.cssRules.length, true);
		const parsed = parseSingleRule(rule, this, null);
		const rules = this.cssRules;
		const newType = parsed.type;
		const hierarchyError = () =>
			new DOMException(
				"Failed to execute 'insertRule' on 'CSSStyleSheet': Failed to insert the rule.",
				'HierarchyRequestError',
			);
		if (newType === VirtualCSSRule.IMPORT_RULE) {
			for (let i = 0; i < idx; i++) {
				const t = rules[i].type;
				if (
					t !== VirtualCSSRule.IMPORT_RULE &&
					t !== VirtualCSSRule.CHARSET_RULE
				) {
					throw hierarchyError();
				}
			}
		} else if (newType === VirtualCSSRule.NAMESPACE_RULE) {
			for (let i = 0; i < idx; i++) {
				const t = rules[i].type;
				if (
					t !== VirtualCSSRule.IMPORT_RULE &&
					t !== VirtualCSSRule.CHARSET_RULE &&
					t !== VirtualCSSRule.NAMESPACE_RULE
				) {
					throw hierarchyError();
				}
			}
			for (let i = idx; i < rules.length; i++) {
				if (rules[i].type === VirtualCSSRule.IMPORT_RULE) {
					throw hierarchyError();
				}
			}
		} else if (newType !== VirtualCSSRule.CHARSET_RULE) {
			for (let i = idx; i < rules.length; i++) {
				const t = rules[i].type;
				if (
					t === VirtualCSSRule.IMPORT_RULE ||
					t === VirtualCSSRule.NAMESPACE_RULE
				) {
					throw hierarchyError();
				}
			}
		}
		rules.splice(idx, 0, parsed);
		this._rawCssText = null;
		return idx;
	}

	deleteRule(index: number): void {
		const idx = assertRuleIndex(index, this.cssRules.length, false);
		const [removed] = this.cssRules.splice(idx, 1);
		removed.parentStyleSheet = null;
		removed.parentRule = null;
		this._rawCssText = null;
	}

	addRule(selector = '', style = '', index = this.cssRules.length): number {
		this.insertRule(`${selector} { ${style} }`, index);
		return -1;
	}

	removeRule(index = 0): void {
		this.deleteRule(index);
	}

	replaceSync(text: string): void {
		for (const existing of this.cssRules) {
			existing.parentStyleSheet = null;
			existing.parentRule = null;
		}
		this.cssRules.length = 0;
		const raw = String(text ?? '');
		this._rawCssText = raw;
		const ast = parseStylesheet(raw);
		for (const node of ast) {
			this.cssRules.push(astNodeToVirtualRule(node, this, null));
		}
	}

	replace(text: string): Promise<VirtualCSSStyleSheet> {
		try {
			this.replaceSync(text);
			return Promise.resolve(this);
		} catch (err) {
			return Promise.reject(err);
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualCSS namespace (escape, supports)
// ---------------------------------------------------------------------------

const KNOWN_CSS_PROPERTIES = new Set([
	'accent-color',
	'align-content',
	'align-items',
	'align-self',
	'all',
	'animation',
	'animation-delay',
	'animation-direction',
	'animation-duration',
	'animation-fill-mode',
	'animation-iteration-count',
	'animation-name',
	'animation-play-state',
	'animation-timing-function',
	'appearance',
	'aspect-ratio',
	'backdrop-filter',
	'backface-visibility',
	'background',
	'background-attachment',
	'background-blend-mode',
	'background-clip',
	'background-color',
	'background-image',
	'background-origin',
	'background-position',
	'background-repeat',
	'background-size',
	'block-size',
	'border',
	'border-block',
	'border-bottom',
	'border-collapse',
	'border-color',
	'border-inline',
	'border-left',
	'border-radius',
	'border-right',
	'border-spacing',
	'border-style',
	'border-top',
	'border-width',
	'bottom',
	'box-shadow',
	'box-sizing',
	'caret-color',
	'clear',
	'clip',
	'clip-path',
	'color',
	'color-scheme',
	'column-gap',
	'columns',
	'contain',
	'container',
	'container-name',
	'container-type',
	'content',
	'cursor',
	'direction',
	'display',
	'fill',
	'filter',
	'flex',
	'flex-basis',
	'flex-direction',
	'flex-flow',
	'flex-grow',
	'flex-shrink',
	'flex-wrap',
	'float',
	'font',
	'font-family',
	'font-feature-settings',
	'font-size',
	'font-stretch',
	'font-style',
	'font-variant',
	'font-variation-settings',
	'font-weight',
	'gap',
	'grid',
	'grid-area',
	'grid-auto-columns',
	'grid-auto-flow',
	'grid-auto-rows',
	'grid-column',
	'grid-row',
	'grid-template',
	'grid-template-areas',
	'grid-template-columns',
	'grid-template-rows',
	'height',
	'inline-size',
	'inset',
	'isolation',
	'justify-content',
	'justify-items',
	'justify-self',
	'left',
	'letter-spacing',
	'line-height',
	'list-style',
	'list-style-type',
	'margin',
	'margin-block',
	'margin-bottom',
	'margin-inline',
	'margin-left',
	'margin-right',
	'margin-top',
	'mask',
	'max-block-size',
	'max-height',
	'max-inline-size',
	'max-width',
	'min-block-size',
	'min-height',
	'min-inline-size',
	'min-width',
	'mix-blend-mode',
	'object-fit',
	'object-position',
	'opacity',
	'order',
	'outline',
	'outline-color',
	'outline-offset',
	'outline-style',
	'outline-width',
	'overflow',
	'overflow-wrap',
	'overflow-x',
	'overflow-y',
	'overscroll-behavior',
	'padding',
	'padding-block',
	'padding-bottom',
	'padding-inline',
	'padding-left',
	'padding-right',
	'padding-top',
	'perspective',
	'place-content',
	'place-items',
	'place-self',
	'pointer-events',
	'position',
	'resize',
	'right',
	'rotate',
	'row-gap',
	'scale',
	'scroll-behavior',
	'scroll-margin',
	'scroll-padding',
	'scroll-snap-align',
	'scroll-snap-type',
	'stroke',
	'stroke-width',
	'tab-size',
	'table-layout',
	'text-align',
	'text-decoration',
	'text-indent',
	'text-overflow',
	'text-shadow',
	'text-transform',
	'top',
	'touch-action',
	'transform',
	'transform-origin',
	'transition',
	'transition-delay',
	'transition-duration',
	'transition-property',
	'transition-timing-function',
	'translate',
	'unicode-bidi',
	'user-select',
	'vertical-align',
	'visibility',
	'white-space',
	'width',
	'will-change',
	'word-break',
	'word-spacing',
	'writing-mode',
	'z-index',
	'zoom',
]);

function isDisplayValue(val: string): boolean {
	switch (val) {
		case 'block':
		case 'inline':
		case 'inline-block':
		case 'flex':
		case 'inline-flex':
		case 'grid':
		case 'inline-grid':
		case 'flow-root':
		case 'none':
		case 'contents':
		case 'table':
		case 'table-row':
		case 'table-cell':
		case 'list-item':
			return true;
		default:
			return false;
	}
}

function hasBalancedDelimiters(input: string): boolean {
	let parens = 0;
	let brackets = 0;
	let quote: string | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (quote) {
			if (ch === '\\') {
				i++;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === '(') {
			parens++;
		} else if (ch === ')') {
			parens--;
			if (parens < 0) return false;
		} else if (ch === '[') {
			brackets++;
		} else if (ch === ']') {
			brackets--;
			if (brackets < 0) return false;
		} else if (ch === '{' || ch === '}' || ch === ';') {
			return false;
		}
	}
	return quote === null && parens === 0 && brackets === 0;
}

const CUSTOM_PROP_WS_RE = /\s/;
const SELECTOR_FUNC_RE = /^selector\s*\(/i;
const NOT_PREFIX_RE = /^not\s+/i;

function startsWithNotWs(s: string): boolean {
	if (s.length < 4) return false;
	if (
		(s.charCodeAt(0) | 32) !== 110 ||
		(s.charCodeAt(1) | 32) !== 111 ||
		(s.charCodeAt(2) | 32) !== 116
	) {
		return false;
	}
	const c3 = s.charCodeAt(3);
	if (c3 === 32 || (c3 >= 9 && c3 <= 13)) return true;
	// Fall back to regex so non-ASCII JS whitespace keeps exact parity.
	return c3 > 127 ? NOT_PREFIX_RE.test(s) : false;
}

function supportsPropertyValue(property: string, value: string): boolean {
	const prop = String(property).trim();
	const val = String(value).trim();
	if (!prop || !val) return false;
	if (!hasBalancedDelimiters(val)) return false;

	if (prop.startsWith('--')) {
		const len = prop.length;
		if (len <= 2) return false;
		for (let i = 2; i < len; i++) {
			const c = prop.charCodeAt(i);
			if (c === 32 || (c >= 9 && c <= 13)) return false;
			// Fall back to regex so non-ASCII JS whitespace keeps exact parity.
			if (c > 127) return !CUSTOM_PROP_WS_RE.test(prop);
		}
		return true;
	}

	const lowerProp = prop.toLowerCase();
	let unprefixed = lowerProp;
	if (lowerProp.charCodeAt(0) === 45) {
		if (lowerProp.startsWith('-webkit-')) unprefixed = lowerProp.slice(8);
		else if (lowerProp.startsWith('-moz-')) unprefixed = lowerProp.slice(5);
		else if (lowerProp.startsWith('-ms-')) unprefixed = lowerProp.slice(4);
		else if (lowerProp.startsWith('-o-')) unprefixed = lowerProp.slice(3);
	}
	if (
		!KNOWN_CSS_PROPERTIES.has(lowerProp) &&
		(unprefixed === lowerProp || !KNOWN_CSS_PROPERTIES.has(unprefixed))
	) {
		return false;
	}

	let lowerVal = val.toLowerCase();
	const vLen = lowerVal.length;
	const vLast = vLen >= 10 ? lowerVal.charCodeAt(vLen - 1) : 0;
	if (vLen >= 10 && (vLast === 116 || vLast <= 32)) {
		let e = vLen;
		while (e > 0) {
			const c = lowerVal.charCodeAt(e - 1);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			e--;
		}
		if (e >= 10 && lowerVal.endsWith('!important', e)) {
			e -= 10;
			while (e > 0) {
				const c = lowerVal.charCodeAt(e - 1);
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
				e--;
			}
			lowerVal = lowerVal.slice(0, e);
		}
	}
	if (!lowerVal) return false;
	if (
		lowerVal === 'initial' ||
		lowerVal === 'inherit' ||
		lowerVal === 'unset' ||
		lowerVal === 'revert' ||
		lowerVal.includes('var(')
	) {
		return true;
	}

	if (lowerProp === 'display') {
		return isDisplayValue(lowerVal);
	}
	return true;
}

function splitTopLevelKeyword(input: string, keyword: 'and' | 'or'): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	const kw = ` ${keyword} `;
	const lower = input.toLowerCase();
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === '(') depth++;
		else if (ch === ')') depth = Math.max(0, depth - 1);
		else if (depth === 0 && lower.startsWith(kw, i)) {
			parts.push(input.slice(start, i).trim());
			i += kw.length - 1;
			start = i + 1;
		}
	}
	if (parts.length > 0) {
		parts.push(input.slice(start).trim());
	}
	return parts;
}

function evaluateSupportsCondition(raw: string): boolean {
	const expr = raw.trim();
	if (!expr) return false;

	const orParts = splitTopLevelKeyword(expr, 'or');
	if (orParts.length > 1) {
		return orParts.some((part) => evaluateSupportsCondition(part));
	}

	const andParts = splitTopLevelKeyword(expr, 'and');
	if (andParts.length > 1) {
		return andParts.every((part) => evaluateSupportsCondition(part));
	}

	if (
		expr.length >= 4 &&
		(expr.charCodeAt(0) | 32) === 110 &&
		(expr.charCodeAt(1) | 32) === 111 &&
		(expr.charCodeAt(2) | 32) === 116
	) {
		const c3 = expr.charCodeAt(3);
		if (
			c3 === 32 ||
			c3 === 9 ||
			c3 === 10 ||
			c3 === 13 ||
			c3 === 12 ||
			c3 === 11
		) {
			let i = 4;
			while (i < expr.length) {
				const c = expr.charCodeAt(i);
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
				i++;
			}
			return !evaluateSupportsCondition(expr.slice(i));
		}
	}

	if (
		expr.length >= 9 &&
		(expr.charCodeAt(0) | 32) === 115 &&
		SELECTOR_FUNC_RE.test(expr) &&
		expr.endsWith(')')
	) {
		const inner = expr.slice(expr.indexOf('(') + 1, -1).trim();
		return inner.length > 0 && hasBalancedDelimiters(inner);
	}

	if (expr.startsWith('(') && expr.endsWith(')')) {
		const inner = expr.slice(1, -1).trim();
		if (
			inner.startsWith('(') ||
			startsWithNotWs(inner) ||
			splitTopLevelKeyword(inner, 'and').length > 1 ||
			splitTopLevelKeyword(inner, 'or').length > 1
		) {
			return evaluateSupportsCondition(inner);
		}
		const colonIdx = inner.indexOf(':');
		if (colonIdx === -1) return false;
		return supportsPropertyValue(
			inner.slice(0, colonIdx),
			inner.slice(colonIdx + 1),
		);
	}

	const colonIdx = expr.indexOf(':');
	if (colonIdx !== -1) {
		return supportsPropertyValue(
			expr.slice(0, colonIdx),
			expr.slice(colonIdx + 1),
		);
	}

	return false;
}

const CSS_HEX_ESC: string[] = new Array(128);
for (let c = 0; c < 16; c++) {
	CSS_HEX_ESC[c] = `\\${'0123456789abcdef'[c]} `;
}
for (let c = 16; c < 128; c++) {
	CSS_HEX_ESC[c] =
		`\\${'0123456789abcdef'[c >>> 4]}${'0123456789abcdef'[c & 15]} `;
}

export const VirtualCSS = {
	escape(value: string): string {
		const str = String(value);
		const length = str.length;
		let result = '';
		let last = 0;
		const firstCodeUnit = length > 0 ? str.charCodeAt(0) : -1;

		for (let i = 0; i < length; i++) {
			const codeUnit = str.charCodeAt(i);
			if (codeUnit === 0x0000) {
				result += str.slice(last, i) + '\uFFFD';
				last = i + 1;
				continue;
			}
			if (
				(codeUnit >= 0x0001 && codeUnit <= 0x001f) ||
				codeUnit === 0x007f ||
				(i === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
				(i === 1 &&
					codeUnit >= 0x0030 &&
					codeUnit <= 0x0039 &&
					firstCodeUnit === 0x002d)
			) {
				result += str.slice(last, i) + CSS_HEX_ESC[codeUnit];
				last = i + 1;
				continue;
			}
			if (i === 0 && length === 1 && codeUnit === 0x002d) {
				return '\\-';
			}
			if (
				codeUnit >= 0x0080 ||
				codeUnit === 0x002d ||
				codeUnit === 0x005f ||
				(codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
				(codeUnit >= 0x0041 && codeUnit <= 0x005a) ||
				(codeUnit >= 0x0061 && codeUnit <= 0x007a)
			) {
				continue;
			}
			result += `${str.slice(last, i)}\\${str[i]}`;
			last = i + 1;
		}
		if (last === 0) return str;
		return last < length ? result + str.slice(last) : result;
	},

	supports(conditionOrProperty: string, value?: string): boolean {
		if (arguments.length >= 2 && value !== undefined) {
			return supportsPropertyValue(conditionOrProperty, value);
		}
		return evaluateSupportsCondition(String(conditionOrProperty));
	},
};

// ---------------------------------------------------------------------------
// VirtualMediaQueryList & Media Query Evaluator
// ---------------------------------------------------------------------------

export interface VirtualViewportMediaEnv extends ViewportMediaEnv {
	reducedMotion?: 'reduce' | 'no-preference';
	devicePixelRatio?: number;
	pointer?: 'none' | 'coarse' | 'fine';
	hover?: 'none' | 'hover';
	forcedColors?: 'none' | 'active';
	prefersContrast?: 'no-preference' | 'more' | 'less' | 'custom';
	prefersReducedTransparency?: 'no-preference' | 'reduce';
	invertedColors?: 'none' | 'inverted';
	colorGamut?: 'srgb' | 'p3' | 'rec2020';
}

const DEFAULT_MQ_ENV: MediaQueryEnv = {
	width: 1280,
	height: 720,
	colorScheme: 'light',
	mediaType: 'screen',
	reducedMotion: 'no-preference',
	devicePixelRatio: 1,
	pointer: 'fine',
	hover: 'hover',
};

const mergedMqEnvCache = new Map<string, MediaQueryEnv>();
const MERGED_MQ_ENV_CACHE_MAX = 64;
const MERGED_MQ_ENV_CACHE_EVICT_BATCH = Math.max(
	1,
	MERGED_MQ_ENV_CACHE_MAX >> 3,
);
let lastMergedMqEnv: MediaQueryEnv = DEFAULT_MQ_ENV;

function matchesMqEnv(
	viewport: Partial<MediaQueryEnv>,
	env: MediaQueryEnv,
): boolean {
	return (
		(viewport.width ?? DEFAULT_MQ_ENV.width) === env.width &&
		(viewport.height ?? DEFAULT_MQ_ENV.height) === env.height &&
		(viewport.colorScheme ?? DEFAULT_MQ_ENV.colorScheme) === env.colorScheme &&
		(viewport.mediaType ?? DEFAULT_MQ_ENV.mediaType) === env.mediaType &&
		(viewport.dpr ?? DEFAULT_MQ_ENV.dpr) === env.dpr &&
		(viewport.devicePixelRatio ?? DEFAULT_MQ_ENV.devicePixelRatio) ===
			env.devicePixelRatio &&
		(viewport.reducedMotion ?? DEFAULT_MQ_ENV.reducedMotion) ===
			env.reducedMotion &&
		(viewport.forcedColors ?? DEFAULT_MQ_ENV.forcedColors) ===
			env.forcedColors &&
		(viewport.prefersContrast ?? DEFAULT_MQ_ENV.prefersContrast) ===
			env.prefersContrast &&
		(viewport.prefersReducedTransparency ??
			DEFAULT_MQ_ENV.prefersReducedTransparency) ===
			env.prefersReducedTransparency &&
		(viewport.invertedColors ?? DEFAULT_MQ_ENV.invertedColors) ===
			env.invertedColors &&
		(viewport.colorGamut ?? DEFAULT_MQ_ENV.colorGamut) === env.colorGamut &&
		(viewport.hover ?? DEFAULT_MQ_ENV.hover) === env.hover &&
		(viewport.anyHover ?? DEFAULT_MQ_ENV.anyHover) === env.anyHover &&
		(viewport.pointer ?? DEFAULT_MQ_ENV.pointer) === env.pointer &&
		(viewport.anyPointer ?? DEFAULT_MQ_ENV.anyPointer) === env.anyPointer
	);
}

function resolveMediaQueryEnv(
	viewport: Partial<VirtualViewportMediaEnv> | undefined,
): MediaQueryEnv {
	if (!viewport) return DEFAULT_MQ_ENV;
	if (matchesMqEnv(viewport, DEFAULT_MQ_ENV)) return DEFAULT_MQ_ENV;
	if (matchesMqEnv(viewport, lastMergedMqEnv)) return lastMergedMqEnv;
	const merged: MediaQueryEnv = {
		...DEFAULT_MQ_ENV,
		...viewport,
	};
	const key = `${merged.width}\0${merged.height}\0${merged.colorScheme ?? ''}\0${merged.mediaType ?? ''}\0${merged.dpr ?? ''}\0${merged.devicePixelRatio ?? ''}\0${merged.reducedMotion ?? ''}\0${merged.forcedColors ?? ''}\0${merged.prefersContrast ?? ''}\0${merged.prefersReducedTransparency ?? ''}\0${merged.invertedColors ?? ''}\0${merged.colorGamut ?? ''}\0${merged.hover ?? ''}\0${merged.anyHover ?? ''}\0${merged.pointer ?? ''}\0${merged.anyPointer ?? ''}`;
	let cached = mergedMqEnvCache.get(key);
	if (!cached) {
		if (mergedMqEnvCache.size >= MERGED_MQ_ENV_CACHE_MAX) {
			let removed = 0;
			for (const oldest of mergedMqEnvCache.keys()) {
				mergedMqEnvCache.delete(oldest);
				if (++removed >= MERGED_MQ_ENV_CACHE_EVICT_BATCH) break;
			}
		}
		mergedMqEnvCache.set(key, merged);
		cached = merged;
	}
	lastMergedMqEnv = cached;
	return cached;
}

export function evaluateMediaQueryString(
	query: string,
	viewport?: Partial<VirtualViewportMediaEnv>,
): boolean {
	return evaluateMediaQuery(
		String(query ?? ''),
		resolveMediaQueryEnv(viewport),
	);
}

export class VirtualMediaQueryListEvent extends VirtualEvent {
	get [Symbol.toStringTag](): string {
		return 'MediaQueryListEvent';
	}
	readonly media: string;
	readonly matches: boolean;

	constructor(
		type: string,
		init: { media?: string; matches?: boolean } | null = {},
	) {
		const opts = init ?? {};
		super(type);
		this.media = opts.media ?? '';
		this.matches = Boolean(opts.matches);
	}
}

export type VirtualMediaQueryListListener = (
	event: VirtualMediaQueryListEvent,
) => void;

export class VirtualMediaQueryList extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'MediaQueryList';
	}
	readonly media: string;
	private _matches: boolean;
	onchange: VirtualMediaQueryListListener | null = null;

	constructor(
		media: string,
		initialViewport?: Partial<VirtualViewportMediaEnv>,
	) {
		super();
		this.media = String(media);
		this._matches = evaluateMediaQueryString(this.media, initialViewport);
	}

	get matches(): boolean {
		return this._matches;
	}

	addListener(callback: VirtualMediaQueryListListener | null): void {
		if (!callback) return;
		this.addEventListener('change', callback as (e: VirtualEvent) => void);
	}

	removeListener(callback: VirtualMediaQueryListListener | null): void {
		if (!callback) return;
		this.removeEventListener('change', callback as (e: VirtualEvent) => void);
	}

	evaluate(viewport: Partial<VirtualViewportMediaEnv>): boolean {
		const nextMatches = evaluateMediaQueryString(this.media, viewport);
		if (nextMatches !== this._matches) {
			this._matches = nextMatches;
			const ev = new VirtualMediaQueryListEvent('change', {
				media: this.media,
				matches: nextMatches,
			});
			if (typeof this.onchange === 'function') {
				try {
					this.onchange.call(this, ev);
				} finally {
					this.dispatchEvent(ev);
				}
			} else {
				this.dispatchEvent(ev);
			}
		}
		return this._matches;
	}
}

// ---------------------------------------------------------------------------
// VirtualFontFace & VirtualFontFaceSet
// ---------------------------------------------------------------------------

export type VirtualFontFaceLoadStatus =
	'unloaded' | 'loading' | 'loaded' | 'error';

export interface VirtualFontFaceDescriptors {
	style?: string;
	weight?: string;
	stretch?: string;
	unicodeRange?: string;
	variant?: string;
	featureSettings?: string;
	variationSettings?: string;
	display?: string;
	ascentOverride?: string;
	descentOverride?: string;
	lineGapOverride?: string;
	sizeAdjust?: string;
}

function normalizeFontFamily(family: string): string {
	const s = family.trim();
	let st = 0;
	let en = s.length;
	if (en > 0) {
		const f = s.charCodeAt(0);
		if (f === 34 || f === 39) st = 1;
		if (en > st) {
			const l = s.charCodeAt(en - 1);
			if (l === 34 || l === 39) en--;
		}
	}
	return (st === 0 && en === s.length ? s : s.slice(st, en)).toLowerCase();
}

export class VirtualFontFace {
	get [Symbol.toStringTag](): string {
		return 'FontFace';
	}
	family: string;
	readonly source: string | ArrayBuffer | ArrayBufferView;
	style: string;
	weight: string;
	stretch: string;
	unicodeRange: string;
	variant: string;
	featureSettings: string;
	variationSettings: string;
	display: string;
	ascentOverride: string;
	descentOverride: string;
	lineGapOverride: string;
	sizeAdjust: string;

	private _status: VirtualFontFaceLoadStatus = 'unloaded';
	private _resolveLoaded!: (face: VirtualFontFace) => void;
	private _rejectLoaded!: (reason: unknown) => void;
	readonly loaded: Promise<VirtualFontFace>;

	constructor(
		family: string,
		source: string | ArrayBuffer | ArrayBufferView,
		descriptors: VirtualFontFaceDescriptors | null = {},
	) {
		const opts = descriptors ?? {};
		this.family = String(family);
		this.source = source;
		this.style = opts.style ?? 'normal';
		this.weight = opts.weight ?? 'normal';
		this.stretch = opts.stretch ?? 'normal';
		this.unicodeRange = opts.unicodeRange ?? 'U+0-10FFFF';
		this.variant = opts.variant ?? 'normal';
		this.featureSettings = opts.featureSettings ?? 'normal';
		this.variationSettings = opts.variationSettings ?? 'normal';
		this.display = opts.display ?? 'auto';
		this.ascentOverride = opts.ascentOverride ?? 'normal';
		this.descentOverride = opts.descentOverride ?? 'normal';
		this.lineGapOverride = opts.lineGapOverride ?? 'normal';
		this.sizeAdjust = opts.sizeAdjust ?? '100%';

		this.loaded = new Promise<VirtualFontFace>((resolve, reject) => {
			this._resolveLoaded = resolve;
			this._rejectLoaded = reject;
		});
		// Prevent unhandled rejection when a caller inspects status without awaiting .loaded
		this.loaded.catch(() => {});
	}

	get status(): VirtualFontFaceLoadStatus {
		return this._status;
	}

	load(): Promise<VirtualFontFace> {
		if (this._status === 'loaded' || this._status === 'error') {
			return this.loaded;
		}
		this._status = 'loading';

		let isInvalidString = false;
		if (typeof this.source === 'string') {
			const src = this.source;
			isInvalidString = true;
			for (let k = 0; k < src.length; k++) {
				const c = src.charCodeAt(k);
				if (
					c === 32 ||
					c === 9 ||
					c === 10 ||
					c === 13 ||
					c === 12 ||
					c === 11
				) {
					continue;
				}
				isInvalidString = c >= 128 ? src.trim().length === 0 : false;
				break;
			}
		}
		const isInvalidBuffer =
			this.source instanceof ArrayBuffer && this.source.byteLength === 0;
		const isInvalidView =
			ArrayBuffer.isView(this.source) && this.source.byteLength === 0;

		if (isInvalidString || isInvalidBuffer || isInvalidView) {
			this._status = 'error';
			this._rejectLoaded(
				new Error(`NetworkError: Failed to load font "${this.family}"`),
			);
			return this.loaded;
		}

		this._status = 'loaded';
		this._resolveLoaded(this);
		return this.loaded;
	}
}

const FONT_SIZE_TAIL_RE =
	/\b(?:\d+(?:\.\d+)?(?:px|pt|em|rem|%|vw|vh|ex|ch|cm|mm|in)|xx-small|x-small|small|medium|large|x-large|xx-large)(?:\/\S+)?\s+(.+)$/i;

function extractFontFamiliesFromShorthand(fontSpec: string): string[] {
	// Parse CSS font shorthand such as 'italic bold 16px/1.4 "Inter", sans-serif'
	const cleaned = String(fontSpec).trim();
	if (!cleaned) return [];
	// Locate font-size token (e.g. 16px, 1.2rem, 12pt, medium) and take everything after it
	const sizeMatch = FONT_SIZE_TAIL_RE.exec(cleaned);
	const familyPart = sizeMatch ? sizeMatch[1] : cleaned;
	const out: string[] = [];
	const len = familyPart.length;
	let pos = 0;
	while (pos <= len) {
		let comma = familyPart.indexOf(',', pos);
		if (comma === -1) comma = len;
		const f = normalizeFontFamily(familyPart.slice(pos, comma));
		if (f.length > 0) out.push(f);
		pos = comma + 1;
	}
	return out;
}

export class VirtualFontFaceSet extends VirtualEventTarget {
	get [Symbol.toStringTag](): string {
		return 'FontFaceSet';
	}
	private _faces = new Set<VirtualFontFace>();
	private _status: 'loading' | 'loaded' = 'loaded';
	private _readyPromise: Promise<VirtualFontFaceSet>;

	onloading: ((event: VirtualEvent) => void) | null = null;
	onloadingdone: ((event: VirtualEvent) => void) | null = null;
	onloadingerror: ((event: VirtualEvent) => void) | null = null;

	constructor(initialFaces?: Iterable<VirtualFontFace>) {
		super();
		if (initialFaces) {
			for (const face of initialFaces) {
				this._faces.add(face);
			}
		}
		this._readyPromise = Promise.resolve(this);
	}

	get size(): number {
		return this._faces.size;
	}

	get status(): 'loading' | 'loaded' {
		return this._status;
	}

	get ready(): Promise<VirtualFontFaceSet> {
		return this._readyPromise;
	}

	add(font: VirtualFontFace): this {
		this._faces.add(font);
		return this;
	}

	delete(font: VirtualFontFace): boolean {
		return this._faces.delete(font);
	}

	clear(): void {
		this._faces.clear();
	}

	has(font: VirtualFontFace): boolean {
		return this._faces.has(font);
	}

	values(): IterableIterator<VirtualFontFace> {
		return this._faces.values();
	}

	keys(): IterableIterator<VirtualFontFace> {
		return this._faces.keys();
	}

	entries(): IterableIterator<[VirtualFontFace, VirtualFontFace]> {
		return this._faces.entries();
	}

	forEach(
		callback: (
			value: VirtualFontFace,
			key: VirtualFontFace,
			set: VirtualFontFaceSet,
		) => void,
		thisArg?: unknown,
	): void {
		for (const face of this._faces) {
			callback.call(thisArg, face, face, this);
		}
	}

	[Symbol.iterator](): IterableIterator<VirtualFontFace> {
		return this._faces[Symbol.iterator]();
	}

	private _findMatching(font: string): {
		families: string[];
		matches: VirtualFontFace[];
	} {
		const families = extractFontFamiliesFromShorthand(font);
		const count = families.length;
		if (count === 0) return { families, matches: [] };
		const matches: VirtualFontFace[] = [];
		if (count === 1) {
			const target = families[0];
			for (const face of this._faces) {
				if (normalizeFontFamily(face.family) === target) {
					matches.push(face);
				}
			}
			return { families, matches };
		}
		const familySet = new Set(families);
		for (const face of this._faces) {
			if (familySet.has(normalizeFontFamily(face.family))) {
				matches.push(face);
			}
		}
		return { families, matches };
	}

	check(font: string, _text = ' '): boolean {
		const { families, matches } = this._findMatching(font);
		if (families.length === 0) return false;
		if (matches.length === 0) {
			return true;
		}
		return matches.every((face) => face.status === 'loaded');
	}

	async load(font: string, _text = ' '): Promise<VirtualFontFace[]> {
		const { matches } = this._findMatching(font);
		if (matches.length === 0) {
			return [];
		}

		this._status = 'loading';
		const loadingEv = new VirtualEvent('loading');
		if (typeof this.onloading === 'function') this.onloading(loadingEv);
		this.dispatchEvent(loadingEv);

		let hadError = false;
		const loadedFaces: VirtualFontFace[] = [];

		const runPromise = (async () => {
			for (const face of matches) {
				try {
					const loaded = await face.load();
					loadedFaces.push(loaded);
				} catch {
					hadError = true;
				}
			}
			this._status = 'loaded';
			if (hadError) {
				const errEv = new VirtualEvent('loadingerror');
				if (typeof this.onloadingerror === 'function')
					this.onloadingerror(errEv);
				this.dispatchEvent(errEv);
			} else {
				const doneEv = new VirtualEvent('loadingdone');
				if (typeof this.onloadingdone === 'function')
					this.onloadingdone(doneEv);
				this.dispatchEvent(doneEv);
			}
			return this;
		})();

		this._readyPromise = runPromise;
		await runPromise;
		return loadedFaces;
	}
}

// ---------------------------------------------------------------------------
// VirtualIntersectionObserver & VirtualIntersectionObserverEntry
// ---------------------------------------------------------------------------

export interface VirtualIntersectionObserverInit {
	root?: VirtualElement | null;
	rootMargin?: string;
	scrollMargin?: string;
	threshold?: number | number[];
	delay?: number;
}

export class VirtualIntersectionObserverEntry {
	get [Symbol.toStringTag](): string {
		return 'IntersectionObserverEntry';
	}
	readonly time: number;
	readonly rootBounds: VirtualDOMRect | null;
	readonly boundingClientRect: VirtualDOMRect;
	readonly intersectionRect: VirtualDOMRect;
	readonly isIntersecting: boolean;
	readonly intersectionRatio: number;
	readonly target: VirtualElement;

	constructor(init: {
		time: number;
		rootBounds: VirtualDOMRect | null;
		boundingClientRect: VirtualDOMRect;
		intersectionRect: VirtualDOMRect;
		isIntersecting: boolean;
		intersectionRatio: number;
		target: VirtualElement;
	}) {
		if (!init || typeof init !== 'object') {
			throw new TypeError(
				"Failed to construct 'IntersectionObserverEntry': parameter 1 is not of type 'IntersectionObserverEntryInit'.",
			);
		}
		this.time = init.time;
		this.rootBounds = init.rootBounds;
		this.boundingClientRect = init.boundingClientRect;
		this.intersectionRect = init.intersectionRect;
		this.isIntersecting = init.isIntersecting;
		this.intersectionRatio = init.intersectionRatio;
		this.target = init.target;
	}
}

export type VirtualIntersectionObserverCallback = (
	entries: VirtualIntersectionObserverEntry[],
	observer: VirtualIntersectionObserver,
) => void;

interface MarginSpec {
	value: number;
	unit: 'px' | '%';
}

const ROOT_MARGIN_WS_RE = /\s+/;
const ROOT_MARGIN_TOKEN_RE = /^(-?\d+(?:\.\d+)?)(px|%)$/;

function splitRootMarginTokens(raw: string): string[] {
	const len = raw.length;
	const out: string[] = [];
	let i = 0;
	while (i < len) {
		let c = raw.charCodeAt(i);
		if (c === 32 || (c >= 9 && c <= 13)) {
			i++;
			continue;
		}
		// Fall back to regex splitting so non-ASCII JS whitespace keeps exact parity.
		if (c > 127) {
			return raw.trim().split(ROOT_MARGIN_WS_RE).filter(Boolean);
		}
		const start = i++;
		while (i < len) {
			c = raw.charCodeAt(i);
			if (c === 32 || (c >= 9 && c <= 13)) break;
			if (c > 127) {
				return raw.trim().split(ROOT_MARGIN_WS_RE).filter(Boolean);
			}
			i++;
		}
		out.push(raw.slice(start, i));
		if (out.length > 4) return out;
	}
	return out;
}

const ZERO_MARGIN_SPEC: MarginSpec = Object.freeze({ value: 0, unit: 'px' });
const ZERO_MARGIN_QUAD: [MarginSpec, MarginSpec, MarginSpec, MarginSpec] = [
	ZERO_MARGIN_SPEC,
	ZERO_MARGIN_SPEC,
	ZERO_MARGIN_SPEC,
	ZERO_MARGIN_SPEC,
];

function parseMarginTokenFast(tok: string): MarginSpec | null {
	const len = tok.length;
	if (len === 0 || len > 18) return null;
	let i = 0;
	let sign = 1;
	const c0 = tok.charCodeAt(0);
	if (c0 === 43 || c0 === 45) {
		if (c0 === 45) sign = -1;
		i = 1;
		if (i >= len) return null;
	}
	const intStart = i;
	let intVal = 0;
	while (i < len) {
		const c = tok.charCodeAt(i);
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
	if (i < len && tok.charCodeAt(i) === 46) {
		i++;
		const fracStart = i;
		while (i < len) {
			const c = tok.charCodeAt(i);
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
	const rem = len - i;
	let unit: 'px' | '%';
	if (rem === 1 && tok.charCodeAt(i) === 37) {
		unit = '%';
	} else if (
		rem === 2 &&
		tok.charCodeAt(i) === 112 &&
		tok.charCodeAt(i + 1) === 120
	) {
		unit = 'px';
	} else {
		return null;
	}
	const value =
		i > 15 ? Number(tok.slice(0, i)) : sign * (intVal + fracVal / fracScale);
	return { value: value === 0 ? 0 : value, unit };
}

function parseRootMargin(
	raw = '0px',
): [MarginSpec, MarginSpec, MarginSpec, MarginSpec] {
	if (raw === '0px' || raw === '0px 0px 0px 0px') {
		return ZERO_MARGIN_QUAD.slice() as [
			MarginSpec,
			MarginSpec,
			MarginSpec,
			MarginSpec,
		];
	}
	const tokens = splitRootMarginTokens(raw);
	if (tokens.length === 0) {
		return ZERO_MARGIN_QUAD.slice() as [
			MarginSpec,
			MarginSpec,
			MarginSpec,
			MarginSpec,
		];
	}
	if (tokens.length > 4) {
		throw new DOMException(`Invalid rootMargin: "${raw}"`, 'SyntaxError');
	}
	const parsed: MarginSpec[] = new Array(tokens.length);
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const fast = parseMarginTokenFast(tok);
		if (fast !== null) {
			parsed[i] = fast;
		} else {
			const m = ROOT_MARGIN_TOKEN_RE.exec(tok);
			if (!m) {
				throw new DOMException(
					`Invalid rootMargin token: "${tok}"`,
					'SyntaxError',
				);
			}
			parsed[i] = { value: Number(m[1]), unit: m[2] as 'px' | '%' };
		}
	}
	if (parsed.length === 1) {
		return [parsed[0], parsed[0], parsed[0], parsed[0]];
	}
	if (parsed.length === 2) {
		return [parsed[0], parsed[1], parsed[0], parsed[1]];
	}
	if (parsed.length === 3) {
		return [parsed[0], parsed[1], parsed[2], parsed[1]];
	}
	return [parsed[0], parsed[1], parsed[2], parsed[3]];
}

function formatRootMargin(
	margins: [MarginSpec, MarginSpec, MarginSpec, MarginSpec],
): string {
	return `${margins[0].value}${margins[0].unit} ${margins[1].value}${margins[1].unit} ${margins[2].value}${margins[2].unit} ${margins[3].value}${margins[3].unit}`;
}

function expandRectByMargin(
	rect: VirtualDOMRect,
	margins: [MarginSpec, MarginSpec, MarginSpec, MarginSpec],
): VirtualDOMRect {
	const [topM, rightM, bottomM, leftM] = margins;
	const top = topM.unit === '%' ? (rect.height * topM.value) / 100 : topM.value;
	const right =
		rightM.unit === '%' ? (rect.width * rightM.value) / 100 : rightM.value;
	const bottom =
		bottomM.unit === '%' ? (rect.height * bottomM.value) / 100 : bottomM.value;
	const left =
		leftM.unit === '%' ? (rect.width * leftM.value) / 100 : leftM.value;

	const newLeft = rect.left - left;
	const newTop = rect.top - top;
	const newRight = rect.right + right;
	const newBottom = rect.bottom + bottom;
	return makeRect(newLeft, newTop, newRight - newLeft, newBottom - newTop);
}

interface ObservedIntersectionState {
	previousThresholdIndex: number;
	previousIsIntersecting: boolean;
	hasReported: boolean;
}

export class VirtualIntersectionObserver {
	get [Symbol.toStringTag](): string {
		return 'IntersectionObserver';
	}
	readonly root: VirtualElement | null;
	readonly rootMargin: string;
	readonly scrollMargin: string;
	readonly thresholds: readonly number[];
	readonly delay: number;

	private _callback: VirtualIntersectionObserverCallback;
	private _margins: [MarginSpec, MarginSpec, MarginSpec, MarginSpec];
	private _targets = new Map<VirtualElement, ObservedIntersectionState>();
	private _records: VirtualIntersectionObserverEntry[] = [];

	constructor(
		callback: VirtualIntersectionObserverCallback,
		options?: VirtualIntersectionObserverInit | null,
	) {
		if (typeof callback !== 'function') {
			throw new TypeError('IntersectionObserver callback must be a function');
		}
		this._callback = callback;
		this.root = options?.root ?? null;
		this._margins = parseRootMargin(options?.rootMargin ?? '0px');
		this.rootMargin = formatRootMargin(this._margins);
		this.scrollMargin = formatRootMargin(
			parseRootMargin(options?.scrollMargin ?? '0px'),
		);
		this.delay = options?.delay ?? 0;

		const rawThresholds = options?.threshold ?? 0;
		const rawList = Array.isArray(rawThresholds)
			? rawThresholds
			: [rawThresholds];
		const list: number[] = [];
		let sorted = true;
		if (rawList.length === 0) {
			list.push(0);
		} else {
			let prev = -1;
			for (const t of rawList) {
				const n = Number(t);
				if (!Number.isFinite(n) || n < 0 || n > 1) {
					throw new RangeError(
						`IntersectionObserver threshold must be between 0 and 1, got ${n}`,
					);
				}
				if (n < prev) sorted = false;
				prev = n;
				list.push(n);
			}
		}
		if (!sorted) list.sort((a, b) => a - b);
		this.thresholds = Object.freeze(list);
	}

	observe(target: VirtualElement): void {
		if (this._targets.has(target)) return;
		this._targets.set(target, {
			previousThresholdIndex: -1,
			previousIsIntersecting: false,
			hasReported: false,
		});
	}

	unobserve(target: VirtualElement): void {
		this._targets.delete(target);
	}

	disconnect(): void {
		this._targets.clear();
		this._records.length = 0;
	}

	takeRecords(): VirtualIntersectionObserverEntry[] {
		const out = this._records.slice();
		this._records.length = 0;
		return out;
	}

	notifyLayout(
		rects?:
			| Map<VirtualElement, VirtualDOMRect>
			| ((el: VirtualElement) => VirtualDOMRect),
		rootRect?: VirtualDOMRect | null,
		options?: { defer?: boolean },
	): void {
		if (this._targets.size === 0) return;

		const baseRoot =
			rootRect !== undefined
				? rootRect
				: this.root
					? this.root.getBoundingClientRect()
					: makeRect(0, 0, 1280, 720);
		const expandedRoot = baseRoot
			? expandRectByMargin(baseRoot, this._margins)
			: null;
		const time = nowMs();

		const entries: VirtualIntersectionObserverEntry[] = [];

		const isRectsFn = typeof rects === 'function';
		const rectsMap = !isRectsFn && rects instanceof Map ? rects : null;
		this._targets.forEach((state, target) => {
			let targetRect: VirtualDOMRect;
			if (isRectsFn) {
				targetRect = rects(target);
			} else if (rectsMap) {
				targetRect = rectsMap.get(target) ?? target.getBoundingClientRect();
			} else {
				targetRect = target.getBoundingClientRect();
			}

			let intersectionRect = zeroRect();
			let isIntersecting = false;
			let intersectionRatio = 0;

			if (expandedRoot && rectsOverlapOrTouch(targetRect, expandedRoot)) {
				intersectionRect = intersectRects(targetRect, expandedRoot);
				const targetArea = targetRect.width * targetRect.height;
				const intersectionArea =
					intersectionRect.width * intersectionRect.height;
				if (targetArea > 0) {
					intersectionRatio = Math.min(
						1,
						Math.max(0, intersectionArea / targetArea),
					);
					isIntersecting = intersectionArea > 0;
				} else {
					intersectionRatio = 1;
					isIntersecting = true;
				}
			}

			let thresholdIndex = 0;
			if (!isIntersecting) {
				thresholdIndex = 0;
			} else {
				for (let i = 0; i < this.thresholds.length; i++) {
					const t = this.thresholds[i];
					if (t === 1 ? intersectionRatio >= 1 : intersectionRatio >= t) {
						thresholdIndex = i + 1;
					}
				}
			}

			const changed =
				!state.hasReported ||
				thresholdIndex !== state.previousThresholdIndex ||
				isIntersecting !== state.previousIsIntersecting;

			if (changed) {
				state.hasReported = true;
				state.previousThresholdIndex = thresholdIndex;
				state.previousIsIntersecting = isIntersecting;
				entries.push(
					new VirtualIntersectionObserverEntry({
						time,
						rootBounds: expandedRoot,
						boundingClientRect: targetRect,
						intersectionRect,
						isIntersecting,
						intersectionRatio,
						target,
					}),
				);
			}
		});

		if (entries.length === 0) return;
		for (let i = 0; i < entries.length; i++) {
			this._records.push(entries[i]!);
		}

		if (!options?.defer) {
			const batch = this.takeRecords();
			if (batch.length > 0) {
				this._callback(batch, this);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualResizeObserver & VirtualResizeObserverEntry
// ---------------------------------------------------------------------------

export interface VirtualResizeObserverSize {
	readonly inlineSize: number;
	readonly blockSize: number;
}

export interface VirtualResizeObserverOptions {
	box?: 'content-box' | 'border-box' | 'device-pixel-content-box';
}

export class VirtualResizeObserverEntry {
	get [Symbol.toStringTag](): string {
		return 'ResizeObserverEntry';
	}
	readonly target: VirtualElement;
	readonly contentRect: VirtualDOMRect;
	readonly borderBoxSize: readonly VirtualResizeObserverSize[];
	readonly contentBoxSize: readonly VirtualResizeObserverSize[];
	readonly devicePixelContentBoxSize: readonly VirtualResizeObserverSize[];

	constructor(
		target: VirtualElement,
		contentRect: VirtualDOMRect,
		devicePixelRatio = 1,
	) {
		if (!contentRect || typeof contentRect !== 'object') {
			throw new TypeError(
				"Failed to construct 'ResizeObserverEntry': parameter 2 is not of type 'DOMRectReadOnly'.",
			);
		}
		this.target = target;
		this.contentRect = contentRect;
		const boxSize: VirtualResizeObserverSize = Object.freeze({
			inlineSize: contentRect.width,
			blockSize: contentRect.height,
		});
		const dprBoxSize: VirtualResizeObserverSize = Object.freeze({
			inlineSize: Math.round(contentRect.width * devicePixelRatio),
			blockSize: Math.round(contentRect.height * devicePixelRatio),
		});
		this.contentBoxSize = Object.freeze([boxSize]);
		this.borderBoxSize = Object.freeze([boxSize]);
		this.devicePixelContentBoxSize = Object.freeze([dprBoxSize]);
	}
}

export type VirtualResizeObserverCallback = (
	entries: VirtualResizeObserverEntry[],
	observer: VirtualResizeObserver,
) => void;

interface ObservedResizeState {
	box: 'content-box' | 'border-box' | 'device-pixel-content-box';
	lastWidth: number;
	lastHeight: number;
}

export class VirtualResizeObserver {
	get [Symbol.toStringTag](): string {
		return 'ResizeObserver';
	}
	private _callback: VirtualResizeObserverCallback;
	private _targets = new Map<VirtualElement, ObservedResizeState>();

	constructor(callback: VirtualResizeObserverCallback) {
		if (typeof callback !== 'function') {
			throw new TypeError('ResizeObserver callback must be a function');
		}
		this._callback = callback;
	}

	observe(
		target: VirtualElement,
		options?: VirtualResizeObserverOptions | null,
	): void {
		const box = options?.box ?? 'content-box';
		const existing = this._targets.get(target);
		if (existing && existing.box === box) return;
		this._targets.set(target, {
			box,
			lastWidth: -1,
			lastHeight: -1,
		});
	}

	unobserve(target: VirtualElement): void {
		this._targets.delete(target);
	}

	disconnect(): void {
		this._targets.clear();
	}

	notifyResize(
		targetOrMap: VirtualElement | Map<VirtualElement, Partial<VirtualDOMRect>>,
		rect?: Partial<VirtualDOMRect>,
		devicePixelRatio = 1,
	): void {
		const entries: VirtualResizeObserverEntry[] = [];

		const processOne = (
			el: VirtualElement,
			partial: Partial<VirtualDOMRect>,
		): void => {
			const state = this._targets.get(el);
			if (!state) return;
			const full = makeRect(
				partial.x ?? partial.left ?? 0,
				partial.y ?? partial.top ?? 0,
				partial.width ?? 0,
				partial.height ?? 0,
			);
			if (full.width !== state.lastWidth || full.height !== state.lastHeight) {
				state.lastWidth = full.width;
				state.lastHeight = full.height;
				entries.push(
					new VirtualResizeObserverEntry(el, full, devicePixelRatio),
				);
			}
		};

		if (targetOrMap instanceof Map) {
			for (const [el, partial] of targetOrMap) {
				processOne(el, partial);
			}
		} else {
			processOne(targetOrMap, rect ?? targetOrMap.getBoundingClientRect());
		}

		if (entries.length > 0) {
			this._callback(entries, this);
		}
	}
}

// ---------------------------------------------------------------------------
// VirtualPerformanceObserver & VirtualPerformanceObserverEntryList
// ---------------------------------------------------------------------------

export interface VirtualPerformanceEntry {
	readonly name: string;
	readonly entryType: string;
	readonly startTime: number;
	readonly duration: number;
	toJSON?(): Record<string, unknown>;
}

export function createVirtualPerformanceEntry(
	name: string,
	entryType: string,
	startTime: number,
	duration = 0,
): VirtualPerformanceEntry {
	const entry: VirtualPerformanceEntry = {
		name,
		entryType,
		startTime,
		duration,
		toJSON() {
			return {
				name: this.name,
				entryType: this.entryType,
				startTime: this.startTime,
				duration: this.duration,
			};
		},
	};
	return Object.freeze(entry);
}

export class VirtualPerformanceObserverEntryList {
	get [Symbol.toStringTag](): string {
		return 'PerformanceObserverEntryList';
	}
	private _entries: VirtualPerformanceEntry[];

	constructor(entries: VirtualPerformanceEntry[]) {
		this._entries = (entries ?? []).slice();
	}

	getEntries(): VirtualPerformanceEntry[] {
		return this._entries.slice();
	}

	getEntriesByType(type: string): VirtualPerformanceEntry[] {
		return this._entries.filter((e) => e.entryType === type);
	}

	getEntriesByName(name: string, type?: string): VirtualPerformanceEntry[] {
		return this._entries.filter(
			(e) => e.name === name && (type === undefined || e.entryType === type),
		);
	}
}

export interface VirtualPerformanceObserverInit {
	entryTypes?: string[];
	type?: string;
	buffered?: boolean;
}

export type VirtualPerformanceObserverCallback = (
	list: VirtualPerformanceObserverEntryList,
	observer: VirtualPerformanceObserver,
) => void;

const SUPPORTED_PERFORMANCE_ENTRY_TYPES: readonly string[] = Object.freeze([
	'element',
	'event',
	'first-input',
	'largest-contentful-paint',
	'layout-shift',
	'longtask',
	'mark',
	'measure',
	'navigation',
	'paint',
	'resource',
]);
function isSupportedPerformanceEntryType(name: string): boolean {
	switch (name) {
		case 'element':
		case 'event':
		case 'first-input':
		case 'largest-contentful-paint':
		case 'layout-shift':
		case 'longtask':
		case 'mark':
		case 'measure':
		case 'navigation':
		case 'paint':
		case 'resource':
			return true;
		default:
			return false;
	}
}

export class VirtualPerformanceObserver {
	get [Symbol.toStringTag](): string {
		return 'PerformanceObserver';
	}
	static readonly supportedEntryTypes: readonly string[] =
		SUPPORTED_PERFORMANCE_ENTRY_TYPES;

	private _callback: VirtualPerformanceObserverCallback;
	private _observedTypes = new Set<string>();
	private _records: VirtualPerformanceEntry[] = [];
	private _mode: 'none' | 'single' | 'multiple' = 'none';

	constructor(callback: VirtualPerformanceObserverCallback) {
		if (typeof callback !== 'function') {
			throw new TypeError('PerformanceObserver callback must be a function');
		}
		this._callback = callback;
	}

	observe(options: VirtualPerformanceObserverInit): void {
		const opts = options;
		if (!opts) {
			throw new TypeError(
				'PerformanceObserver.observe requires either "entryTypes" or "type"',
			);
		}
		const entryTypes = opts.entryTypes;
		const type = opts.type;
		if (entryTypes === undefined && type === undefined) {
			throw new TypeError(
				'PerformanceObserver.observe requires either "entryTypes" or "type"',
			);
		}
		if (entryTypes !== undefined && type !== undefined) {
			throw new TypeError(
				'PerformanceObserver.observe cannot specify both "entryTypes" and "type"',
			);
		}

		if (entryTypes !== undefined) {
			if (this._mode === 'single') {
				throw new TypeError(
					'Cannot switch PerformanceObserver from single "type" to "entryTypes"',
				);
			}
			this._mode = 'multiple';
			this._observedTypes.clear();
			for (const t of entryTypes) {
				const name = String(t);
				if (isSupportedPerformanceEntryType(name)) {
					this._observedTypes.add(name);
				}
			}
		} else if (type !== undefined) {
			if (this._mode === 'multiple') {
				throw new TypeError(
					'Cannot switch PerformanceObserver from "entryTypes" to single "type"',
				);
			}
			this._mode = 'single';
			const name = String(type);
			if (isSupportedPerformanceEntryType(name)) {
				this._observedTypes.add(name);
			}
		}
	}

	disconnect(): void {
		this._observedTypes.clear();
		this._records.length = 0;
		this._mode = 'none';
	}

	takeRecords(): VirtualPerformanceEntry[] {
		const out = this._records.slice();
		this._records.length = 0;
		return out;
	}

	notifyEntries(
		entries: VirtualPerformanceEntry[],
		options?: { defer?: boolean },
	): void {
		if (this._observedTypes.size === 0) return;
		let anyMatched = false;
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i];
			if (this._observedTypes.has(entry.entryType)) {
				this._records.push(entry);
				anyMatched = true;
			}
		}
		if (!anyMatched) return;

		if (!options?.defer) {
			const batch = this.takeRecords();
			if (batch.length > 0) {
				this._callback(new VirtualPerformanceObserverEntryList(batch), this);
			}
		}
	}
}
