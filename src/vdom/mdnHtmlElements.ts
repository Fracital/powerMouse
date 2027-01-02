// Spec-faithful virtual HTML and SVG element subclasses extending VirtualElement.
// Zero side effects on import; all per-document state uses WeakMaps for strict isolation.

import { VirtualCSSRule, VirtualCSSStyleSheet } from './mdnCssomObservers';
import {
	VirtualFocusEvent,
	VirtualMouseEvent,
	VirtualSubmitEvent,
} from './mdnEvents';
import {
	asciiLower,
	isElementUnfocusable,
	markVirtualEventTrusted,
	parseHTMLFragment,
	registerFocusEventConstructor,
	registerOpenModalDialog,
	scheduleSlotChangeEvent,
	serializeChildren,
	unregisterOpenModalDialog,
	VirtualDocument,
	VirtualDocumentFragment,
	VirtualElement,
	VirtualEvent,
	VirtualHTMLFormControlsCollection,
	VirtualNode,
	VirtualRadioNodeList,
	VirtualShadowRoot,
	VirtualToggleEvent,
} from './VirtualDOM';

registerFocusEventConstructor(VirtualFocusEvent);

export { VirtualHTMLFormControlsCollection, VirtualRadioNodeList };

const docActiveElements = new WeakMap<VirtualDocument, VirtualElement | null>();
const docAnchorHooks = new WeakMap<
	VirtualDocument,
	(anchor: VirtualElement) => void
>();
const docFormSubmitHooks = new WeakMap<
	VirtualDocument,
	(form: VirtualElement, submitter: VirtualElement | null) => void
>();
const docDialogModalHooks = new WeakMap<
	VirtualDocument,
	(dialog: VirtualElement, isModalOpen: boolean) => void
>();
const slotManualNodes = new WeakMap<VirtualElement, VirtualNode[]>();
const nodeManualSlot = new WeakMap<VirtualNode, VirtualHTMLSlotElement>();

export function setDocumentDialogModalHook(
	doc: VirtualDocument,
	hook: ((dialog: VirtualElement, isModalOpen: boolean) => void) | null,
): void {
	if (hook) docDialogModalHooks.set(doc, hook);
	else docDialogModalHooks.delete(doc);
}

export function setDocumentAnchorHook(
	doc: VirtualDocument,
	hook: ((anchor: VirtualElement) => void) | null,
): void {
	if (hook) docAnchorHooks.set(doc, hook);
	else docAnchorHooks.delete(doc);
}

export function setDocumentFormSubmitHook(
	doc: VirtualDocument,
	hook:
		((form: VirtualElement, submitter: VirtualElement | null) => void) | null,
): void {
	if (hook) docFormSubmitHooks.set(doc, hook);
	else docFormSubmitHooks.delete(doc);
}

export function getActiveVirtualElement(
	doc: VirtualDocument,
): VirtualElement | null {
	return docActiveElements.get(doc) ?? null;
}

function hasUrlScheme(value: string): boolean {
	const c0 = value.charCodeAt(0);
	if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122))) return false;
	const colon = value.indexOf(':');
	if (colon <= 0) return false;
	for (let i = 1; i < colon; i++) {
		const c = value.charCodeAt(i);
		if (!(
			(c >= 65 && c <= 90) ||
			(c >= 97 && c <= 122) ||
			(c >= 48 && c <= 57) ||
			c === 43 ||
			c === 45 ||
			c === 46
		)) {
			return false;
		}
	}
	return true;
}

function resolveDocumentUrl(
	doc: VirtualDocument | null,
	raw: string | null,
): string {
	if (raw === null) return '';
	const trimmed = raw.trim();
	const base = doc ? doc.baseURI || doc.url : '';
	const hasBase = base !== '' && base !== 'about:blank';
	if (!trimmed) {
		return hasBase ? base : '';
	}
	if (hasUrlScheme(trimmed)) {
		try {
			return new URL(trimmed).href;
		} catch {
			// Fall through to base resolution if the scheme-prefixed string is invalid alone.
		}
	}
	if (hasBase) {
		try {
			return new URL(trimmed, base).href;
		} catch {
			return raw;
		}
	}
	return raw;
}

function parseUrlOrNull(
	doc: VirtualDocument | null,
	raw: string | null,
): URL | null {
	if (raw === null) return null;
	const trimmed = raw.trim();
	const base = doc ? doc.baseURI || doc.url : '';
	const hasBase = base !== '' && base !== 'about:blank';
	if (!trimmed) {
		if (!hasBase) return null;
		try {
			return new URL(base);
		} catch {
			return null;
		}
	}
	if (hasUrlScheme(trimmed)) {
		try {
			return new URL(trimmed);
		} catch {
			// Fall through to base resolution if the scheme-prefixed string is invalid alone.
		}
	}
	if (hasBase) {
		try {
			return new URL(trimmed, base);
		} catch {
			return null;
		}
	}
	return null;
}

function parseNonNegativeInt(raw: string | null, fallback: number): number {
	if (raw === null) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < 0) return fallback;
	return parsed;
}

function parsePositiveInt(raw: string | null, fallback: number): number {
	if (raw === null) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return parsed;
}

function isCrossOriginWs(c: number): boolean {
	return (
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
	);
}

function normalizeCrLf(raw: string): string {
	let idx = raw.indexOf('\r');
	if (idx === -1) return raw;
	const len = raw.length;
	let out = '';
	let last = 0;
	while (idx !== -1) {
		out += raw.slice(last, idx) + '\n';
		last = idx + 1 < len && raw.charCodeAt(idx + 1) === 10 ? idx + 2 : idx + 1;
		idx = raw.indexOf('\r', last);
	}
	return out + raw.slice(last);
}

function normalizeCrossOrigin(raw: string | null): string | null {
	if (raw === null) return null;
	if (raw === '' || raw === 'anonymous') return 'anonymous';
	if (raw === 'use-credentials') return 'use-credentials';
	let s = 0;
	let e = raw.length;
	if (e < 15) return 'anonymous';
	while (s < e && isCrossOriginWs(raw.charCodeAt(s))) s++;
	while (e > s && isCrossOriginWs(raw.charCodeAt(e - 1))) e--;
	if (e - s !== 15 || (raw.charCodeAt(s) | 32) !== 117) return 'anonymous';
	return (raw.charCodeAt(s + 1) | 32) === 115 &&
		(raw.charCodeAt(s + 2) | 32) === 101 &&
		raw.charCodeAt(s + 3) === 45 &&
		(raw.charCodeAt(s + 4) | 32) === 99 &&
		(raw.charCodeAt(s + 5) | 32) === 114 &&
		(raw.charCodeAt(s + 6) | 32) === 101 &&
		(raw.charCodeAt(s + 7) | 32) === 100 &&
		(raw.charCodeAt(s + 8) | 32) === 101 &&
		(raw.charCodeAt(s + 9) | 32) === 110 &&
		(raw.charCodeAt(s + 10) | 32) === 116 &&
		(raw.charCodeAt(s + 11) | 32) === 105 &&
		(raw.charCodeAt(s + 12) | 32) === 97 &&
		(raw.charCodeAt(s + 13) | 32) === 108 &&
		(raw.charCodeAt(s + 14) | 32) === 115
		? 'use-credentials'
		: 'anonymous';
}

function isReferrerPolicy(value: string): boolean {
	return (
		value === 'no-referrer' ||
		value === 'no-referrer-when-downgrade' ||
		value === 'same-origin' ||
		value === 'origin' ||
		value === 'strict-origin' ||
		value === 'origin-when-cross-origin' ||
		value === 'strict-origin-when-cross-origin' ||
		value === 'unsafe-url'
	);
}

function getReferrerPolicy(raw: string | null): string {
	if (!raw) return '';
	const len = raw.length;
	if (len < 6 || len > 31) return '';
	if (isReferrerPolicy(raw)) return raw;
	const lower = asciiLower(raw);
	return isReferrerPolicy(lower) ? lower : '';
}

function isAsciiFalse(raw: string): boolean {
	if (raw === 'false') return true;
	if (raw.length !== 5) return false;
	return (
		(raw.charCodeAt(0) | 32) === 102 &&
		(raw.charCodeAt(1) | 32) === 97 &&
		(raw.charCodeAt(2) | 32) === 108 &&
		(raw.charCodeAt(3) | 32) === 115 &&
		(raw.charCodeAt(4) | 32) === 101
	);
}

function isAsciiImage(raw: string): boolean {
	if (raw === 'image') return true;
	if (raw.length !== 5) return false;
	return (
		(raw.charCodeAt(0) | 32) === 105 &&
		(raw.charCodeAt(1) | 32) === 109 &&
		(raw.charCodeAt(2) | 32) === 97 &&
		(raw.charCodeAt(3) | 32) === 103 &&
		(raw.charCodeAt(4) | 32) === 101
	);
}

function isDisplayNone(raw: string): boolean {
	if (raw === 'none') return true;
	let s = 0;
	let e = raw.length;
	if (e < 4) return false;
	while (
		s < e &&
		(raw.charCodeAt(s) === 32 ||
			(raw.charCodeAt(s) >= 9 && raw.charCodeAt(s) <= 13))
	)
		s++;
	while (
		e > s &&
		(raw.charCodeAt(e - 1) === 32 ||
			(raw.charCodeAt(e - 1) >= 9 && raw.charCodeAt(e - 1) <= 13))
	)
		e--;
	if (
		(s < raw.length && raw.charCodeAt(s) > 127) ||
		(e > 0 && raw.charCodeAt(e - 1) > 127)
	) {
		return raw.trim().toLowerCase() === 'none';
	}
	if (e - s !== 4) return false;
	return (
		(raw.charCodeAt(s) | 32) === 110 &&
		(raw.charCodeAt(s + 1) | 32) === 111 &&
		(raw.charCodeAt(s + 2) | 32) === 110 &&
		(raw.charCodeAt(s + 3) | 32) === 101
	);
}

function setBooleanAttribute(
	el: VirtualElement,
	name: string,
	value: boolean,
): void {
	if (value) {
		el._setAttributeInternal(name, '');
	} else {
		el._removeAttributeInternal(name);
	}
}

function visitElements(
	root: VirtualNode,
	fn: (el: VirtualElement) => boolean | void,
): boolean {
	if (root.nodeType === 1 && fn(root as VirtualElement) === false) {
		return false;
	}
	const children = root._childNodes;
	for (let i = 0; i < children.length; i++) {
		const child = children[i];
		if (child.nodeType === 1 && !visitElements(child, fn)) return false;
	}
	return true;
}

function getTreeRoot(node: VirtualNode): VirtualNode {
	let cur: VirtualNode = node;
	while (cur.parentNode) {
		cur = cur.parentNode;
	}
	return cur;
}

function resolveFormOwner(el: VirtualElement): VirtualHTMLFormElement | null {
	const formId = el.getAttribute('form');
	if (formId !== null) {
		if (!formId) return null;
		const root = getTreeRoot(el);
		if (root === el.ownerDocument && el.ownerDocument) {
			const target = el.ownerDocument.getElementById(formId);
			if (
				target instanceof VirtualHTMLFormElement ||
				target?.localName === 'form'
			) {
				return target as VirtualHTMLFormElement;
			}
		}
		// Tree search within the element's own root (handles ShadowRoot and
		// disconnected trees without crossing shadow boundaries).
		const stack: VirtualNode[] = [root];
		while (stack.length > 0) {
			const node = stack.pop()!;
			const children = node._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i];
				if (child instanceof VirtualElement) {
					stack.push(child);
				}
			}
			if (
				node instanceof VirtualElement &&
				(node instanceof VirtualHTMLFormElement || node.localName === 'form') &&
				node.id === formId
			) {
				return node as VirtualHTMLFormElement;
			}
		}
		return null;
	}
	let cur: VirtualElement | null = el.parentElement;
	while (cur) {
		if (cur instanceof VirtualHTMLFormElement || cur.localName === 'form') {
			return cur as VirtualHTMLFormElement;
		}
		cur = cur.parentElement;
	}
	return null;
}

export function isFormControlDisabled(el: VirtualElement): boolean {
	if (el.hasAttribute('disabled')) return true;
	if (
		el.localName === 'option' &&
		el.parentElement?.localName === 'optgroup' &&
		el.parentElement.hasAttribute('disabled')
	) {
		return true;
	}
	let cur: VirtualElement | null = el.parentElement;
	let childInFieldset: VirtualElement = el;
	while (cur) {
		if (cur.localName === 'fieldset' && cur.hasAttribute('disabled')) {
			let firstLegend: VirtualElement | null = null;
			for (const c of cur.childNodes) {
				if (c instanceof VirtualElement && c.localName === 'legend') {
					firstLegend = c;
					break;
				}
			}
			if (
				!firstLegend ||
				(childInFieldset !== firstLegend && !firstLegend.contains(el))
			) {
				return true;
			}
		}
		childInFieldset = cur;
		cur = cur.parentElement;
	}
	return false;
}

function isInsideDatalist(el: VirtualElement): boolean {
	let cur: VirtualElement | null = el.parentElement;
	while (cur) {
		if (cur.localName === 'datalist') return true;
		cur = cur.parentElement;
	}
	return false;
}

function isButtonSubmitType(el: VirtualElement): boolean {
	const raw = el.getAttribute('type');
	if (raw === null || raw === 'submit' || raw.length < 5) return true;
	if (raw === 'button' || raw === 'reset') return false;
	let s = 0;
	let e = raw.length;
	while (s < e) {
		const c = raw.charCodeAt(s);
		if (c > 127) {
			const t = raw.trim().toLowerCase();
			return t !== 'button' && t !== 'reset';
		}
		if (c > 32) break;
		s++;
	}
	while (e > s) {
		const c = raw.charCodeAt(e - 1);
		if (c > 127) {
			const t = raw.trim().toLowerCase();
			return t !== 'button' && t !== 'reset';
		}
		if (c > 32) break;
		e--;
	}
	const len = e - s;
	if (
		len === 5 &&
		(raw.charCodeAt(s) | 32) === 114 &&
		(raw.charCodeAt(s + 1) | 32) === 101 &&
		(raw.charCodeAt(s + 2) | 32) === 115 &&
		(raw.charCodeAt(s + 3) | 32) === 101 &&
		(raw.charCodeAt(s + 4) | 32) === 116
	)
		return false;
	if (
		len === 6 &&
		(raw.charCodeAt(s) | 32) === 98 &&
		(raw.charCodeAt(s + 1) | 32) === 117 &&
		(raw.charCodeAt(s + 2) | 32) === 116 &&
		(raw.charCodeAt(s + 3) | 32) === 116 &&
		(raw.charCodeAt(s + 4) | 32) === 111 &&
		(raw.charCodeAt(s + 5) | 32) === 110
	)
		return false;
	return true;
}

export function collectFormEntries(
	form: VirtualElement,
	submitter?: VirtualElement | null,
): Array<[string, string]> {
	const root = getTreeRoot(form);
	const entries: Array<[string, string]> = [];
	const rootKids = root._childNodes;
	const stack: VirtualElement[] = [];
	for (let i = rootKids.length - 1; i >= 0; i--) {
		const c = rootKids[i];
		if (c.nodeType === 1) stack.push(c as VirtualElement);
	}
	while (stack.length > 0) {
		const el = stack.pop()!;
		const children = el._childNodes;
		for (let i = children.length - 1; i >= 0; i--) {
			const c = children[i];
			if (c.nodeType === 1) stack.push(c as VirtualElement);
		}
		const tag = el.localName;
		if (
			tag !== 'input' &&
			tag !== 'textarea' &&
			tag !== 'select' &&
			tag !== 'button'
		) {
			continue;
		}
		if (resolveFormOwner(el) !== form) continue;
		if (isFormControlDisabled(el) || isInsideDatalist(el)) continue;

		const name = el.getAttribute('name') ?? '';

		if (tag === 'input') {
			const rawType = el.getAttribute('type');
			const type = !rawType
				? 'text'
				: isKnownInputType(rawType)
					? rawType
					: (() => {
							const lower = rawType.toLowerCase();
							return isKnownInputType(lower) ? lower : 'text';
						})();
			if (type === 'image') {
				if (el === submitter) {
					entries.push([name ? `${name}.x` : 'x', '0']);
					entries.push([name ? `${name}.y` : 'y', '0']);
				}
				continue;
			}
			if (type === 'submit' || type === 'reset' || type === 'button') {
				if (el === submitter && name) {
					entries.push([name, String(el.value ?? '')]);
				}
				continue;
			}
			if (!name) continue;
			if (type === 'checkbox' || type === 'radio') {
				if (!el.checked) continue;
				const rawVal = el.getAttribute('value');
				entries.push([
					name,
					rawVal !== null ? String(el.value) : el.value || 'on',
				]);
				continue;
			}
			if (type === 'file') {
				const files = (
					el as unknown as { files?: ArrayLike<{ name?: string }> | null }
				).files;
				if (files && files.length > 0) {
					for (let i = 0; i < files.length; i++) {
						entries.push([name, String(files[i]?.name ?? '')]);
					}
				} else {
					entries.push([name, '']);
				}
				continue;
			}
			entries.push([name, String(el.value ?? '')]);
		} else if (tag === 'textarea') {
			if (!name) continue;
			const raw = String(el.value ?? el.textContent ?? '');
			let normalized = raw;
			if (raw.indexOf('\n') !== -1 || raw.indexOf('\r') !== -1) {
				let out = '';
				let last = 0;
				const len = raw.length;
				for (let i = 0; i < len; i++) {
					const c = raw.charCodeAt(i);
					if (c === 13) {
						if (i + 1 < len && raw.charCodeAt(i + 1) === 10) {
							i++;
						} else {
							out += `${raw.slice(last, i)}\r\n`;
							last = i + 1;
						}
					} else if (c === 10) {
						out += `${raw.slice(last, i)}\r\n`;
						last = i + 1;
					}
				}
				if (last > 0) {
					normalized = last < len ? `${out}${raw.slice(last)}` : out;
				}
			}
			entries.push([name, normalized]);
		} else if (tag === 'select') {
			if (!name) continue;
			const multiple = el.hasAttribute('multiple');
			const selectEl = el as unknown as {
				_getOptionsInternal?: () => VirtualElement[];
			};
			let opts: VirtualElement[];
			if (typeof selectEl._getOptionsInternal === 'function') {
				opts = selectEl._getOptionsInternal();
			} else {
				opts = [];
				visitElements(el, (o) => {
					if (o.localName === 'option') opts.push(o);
				});
			}
			let emittedSingle = false;
			for (const opt of opts) {
				const optDisabled =
					opt.hasAttribute('disabled') ||
					(opt.parentElement?.localName === 'optgroup' &&
						opt.parentElement.hasAttribute('disabled'));
				if (optDisabled) continue;
				if (opt.selected) {
					entries.push([name, String(opt.value ?? '')]);
					if (!multiple) {
						emittedSingle = true;
						break;
					}
				}
			}
			if (!multiple && !emittedSingle && opts.length > 0) {
				const idx = el.selectedIndex;
				if (idx >= 0 && idx < opts.length) {
					const opt = opts[idx];
					const optDisabled =
						opt.hasAttribute('disabled') ||
						(opt.parentElement?.localName === 'optgroup' &&
							opt.parentElement.hasAttribute('disabled'));
					if (!optDisabled) {
						entries.push([name, String(opt.value ?? '')]);
					}
				}
			}
		} else if (tag === 'button') {
			if (isButtonSubmitType(el) && el === submitter && name) {
				entries.push([
					name,
					String(el.getAttribute('value') ?? el.value ?? ''),
				]);
			}
		}
	}
	return entries;
}

export interface SerializedFormSubmission {
	actionUrl: string;
	finalUrl: string;
	method: 'get' | 'post' | 'dialog';
	enctype: string;
	target: string;
	entries: Array<[string, string]>;
	body: string | null;
	contentType: string | undefined;
}

const FORM_URLENCODED_SAFE = new Uint8Array(128);
for (let c = 0x30; c <= 0x39; c++) FORM_URLENCODED_SAFE[c] = 1; // 0-9
for (let c = 0x41; c <= 0x5a; c++) FORM_URLENCODED_SAFE[c] = 1; // A-Z
for (let c = 0x61; c <= 0x7a; c++) FORM_URLENCODED_SAFE[c] = 1; // a-z
FORM_URLENCODED_SAFE[0x2a] = 1; // *
FORM_URLENCODED_SAFE[0x2d] = 1; // -
FORM_URLENCODED_SAFE[0x2e] = 1; // .
FORM_URLENCODED_SAFE[0x5f] = 1; // _

const FORM_URLENCODED_PCT = new Array<string>(256);
for (let i = 0; i < 256; i++)
	FORM_URLENCODED_PCT[i] =
		`%${'0123456789ABCDEF'[i >>> 4]}${'0123456789ABCDEF'[i & 15]}`;

function encodeFormComponent(str: string): string {
	const len = str.length;
	let out = '';
	let start = 0;
	for (let i = 0; i < len; i++) {
		const code = str.charCodeAt(i);
		if (code < 128 && FORM_URLENCODED_SAFE[code] === 1) continue;
		if (i > start) out += str.slice(start, i);
		if (code === 0x20) {
			out += '+';
			start = i + 1;
			continue;
		}
		if (code < 128) {
			out += FORM_URLENCODED_PCT[code]!;
			start = i + 1;
			continue;
		}
		// Match URLSearchParams lone-surrogate replacement and UTF-8 percent-encoding.
		if (code < 0x800) {
			out +=
				FORM_URLENCODED_PCT[0xc0 | (code >> 6)]! +
				FORM_URLENCODED_PCT[0x80 | (code & 0x3f)]!;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const low = i + 1 < len ? str.charCodeAt(i + 1) : 0;
			if (low >= 0xdc00 && low <= 0xdfff) {
				const cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
				out +=
					FORM_URLENCODED_PCT[0xf0 | (cp >> 18)]! +
					FORM_URLENCODED_PCT[0x80 | ((cp >> 12) & 0x3f)]! +
					FORM_URLENCODED_PCT[0x80 | ((cp >> 6) & 0x3f)]! +
					FORM_URLENCODED_PCT[0x80 | (cp & 0x3f)]!;
				i++;
			} else {
				out += '%EF%BF%BD';
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			out += '%EF%BF%BD';
		} else {
			out +=
				FORM_URLENCODED_PCT[0xe0 | (code >> 12)]! +
				FORM_URLENCODED_PCT[0x80 | ((code >> 6) & 0x3f)]! +
				FORM_URLENCODED_PCT[0x80 | (code & 0x3f)]!;
		}
		start = i + 1;
	}
	if (start === 0) return str;
	return start < len ? out + str.slice(start) : out;
}

function encodeFormUrlEncoded(entries: Array<[string, string]>): string {
	const n = entries.length;
	if (n === 0) return '';
	let out = `${encodeFormComponent(entries[0]![0])}=${encodeFormComponent(entries[0]![1])}`;
	for (let i = 1; i < n; i++) {
		const pair = entries[i]!;
		out += `&${encodeFormComponent(pair[0])}=${encodeFormComponent(pair[1])}`;
	}
	return out;
}

const FORM_BOUNDARY_NONCE = Math.random().toString(36).slice(2, 10);
let formBoundarySeq = 0;

export function serializeFormSubmission(
	form: VirtualElement,
	submitter?: VirtualElement | null,
	fallbackBaseUri?: string,
): SerializedFormSubmission {
	const doc = form.ownerDocument;
	const base = fallbackBaseUri || doc?.baseURI || doc?.url || 'about:blank';
	const rawAction = submitter?.hasAttribute('formaction')
		? submitter.getAttribute('formaction')
		: form.getAttribute('action');
	const trimmedAction = rawAction !== null ? rawAction.trim() : '';
	let actionUrl = base;
	if (trimmedAction) {
		try {
			actionUrl = new URL(trimmedAction, base).href;
		} catch {
			actionUrl = trimmedAction;
		}
	}

	const rawMethod = (
		submitter?.getAttribute('formmethod') ||
		form.getAttribute('method') ||
		'get'
	)
		.trim()
		.toLowerCase();
	const method: 'get' | 'post' | 'dialog' =
		rawMethod === 'post' || rawMethod === 'dialog' ? rawMethod : 'get';

	const rawEnctype = (
		submitter?.getAttribute('formenctype') ||
		form.getAttribute('enctype') ||
		'application/x-www-form-urlencoded'
	)
		.trim()
		.toLowerCase();
	const enctype =
		rawEnctype === 'multipart/form-data' || rawEnctype === 'text/plain'
			? rawEnctype
			: 'application/x-www-form-urlencoded';

	const target = (
		submitter?.getAttribute('formtarget') ??
		form.getAttribute('target') ??
		''
	).trim();

	const entries = collectFormEntries(form, submitter);

	if (method === 'get') {
		const qs = encodeFormUrlEncoded(entries);
		let finalUrl = actionUrl;
		let parsedOk = false;
		if (actionUrl.indexOf(':') !== -1) {
			try {
				const parsed = new URL(actionUrl);
				parsed.search = qs ? `?${qs}` : '';
				finalUrl = parsed.href;
				parsedOk = true;
			} catch {
				// Fallback below for malformed URLs.
			}
		}
		if (!parsedOk && qs) {
			const qIdx = actionUrl.indexOf('?');
			const stripped = qIdx >= 0 ? actionUrl.slice(0, qIdx) : actionUrl;
			finalUrl = `${stripped}?${qs}`;
		}
		return {
			actionUrl,
			finalUrl,
			method,
			enctype,
			target,
			entries,
			body: null,
			contentType: undefined,
		};
	}

	if (method === 'post') {
		if (enctype === 'text/plain') {
			let body = '';
			for (let i = 0; i < entries.length; i++) {
				const pair = entries[i]!;
				body += `${pair[0]}=${pair[1]}\r\n`;
			}
			return {
				actionUrl,
				finalUrl: actionUrl,
				method,
				enctype,
				target,
				entries,
				body,
				contentType: 'text/plain',
			};
		}
		if (enctype === 'multipart/form-data') {
			const boundary = `----StompFormBoundary${FORM_BOUNDARY_NONCE}${(++formBoundarySeq).toString(36)}`;
			let body = '';
			for (const [k, v] of entries) {
				let safeName = k;
				let dqIdx = k.indexOf('"');
				if (dqIdx !== -1) {
					let buf = '';
					let last = 0;
					while (dqIdx !== -1) {
						buf += k.slice(last, dqIdx) + '%22';
						last = dqIdx + 1;
						dqIdx = k.indexOf('"', last);
					}
					safeName = buf + k.slice(last);
				}
				body += `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n${v}\r\n`;
			}
			body += `--${boundary}--\r\n`;
			return {
				actionUrl,
				finalUrl: actionUrl,
				method,
				enctype,
				target,
				entries,
				body,
				contentType: `multipart/form-data; boundary=${boundary}`,
			};
		}
		return {
			actionUrl,
			finalUrl: actionUrl,
			method,
			enctype,
			target,
			entries,
			body: encodeFormUrlEncoded(entries),
			contentType: 'application/x-www-form-urlencoded',
		};
	}

	return {
		actionUrl,
		finalUrl: actionUrl,
		method,
		enctype,
		target,
		entries,
		body: null,
		contentType: undefined,
	};
}

export const SANDBOX_TOKENS = new Set([
	'allow-downloads',
	'allow-forms',
	'allow-modals',
	'allow-orientation-lock',
	'allow-pointer-lock',
	'allow-popups',
	'allow-popups-to-escape-sandbox',
	'allow-presentation',
	'allow-same-origin',
	'allow-scripts',
	'allow-storage-access-by-user-activation',
	'allow-top-navigation',
	'allow-top-navigation-by-user-activation',
	'allow-top-navigation-to-custom-protocols',
]);

function isLinkRelSupportedToken(token: string): boolean {
	switch (token) {
		case 'alternate':
		case 'canonical':
		case 'dns-prefetch':
		case 'icon':
		case 'manifest':
		case 'modulepreload':
		case 'next':
		case 'nofollow':
		case 'noopener':
		case 'noreferrer':
		case 'pingback':
		case 'preconnect':
		case 'prefetch':
		case 'preload':
		case 'prerender':
		case 'prev':
		case 'search':
		case 'shortcut':
		case 'stylesheet':
			return true;
		default:
			return false;
	}
}

const TOKEN_WS_SPLIT_RE = /[\t\n\f\r ]+/;

function hasTokenWhitespace(s: string): boolean {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) return true;
	}
	return false;
}

export class VirtualAttributeTokenList implements Iterable<string> {
	get [Symbol.toStringTag](): string {
		return 'DOMTokenList';
	}
	constructor(
		private readonly element: VirtualElement,
		private readonly attributeName: string,
		private readonly supportedTokens?: ReadonlySet<string>,
	) {}

	private getTokens(): string[] {
		const raw = this.element.getAttribute(this.attributeName);
		if (!raw) return [];
		const len = raw.length;
		let i = 0;
		let first: string | null = null;
		let out: string[] | null = null;
		let seen: Set<string> | null = null;
		while (i < len) {
			let c = raw.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) {
				i++;
				continue;
			}
			const start = i++;
			while (i < len) {
				c = raw.charCodeAt(i);
				if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) break;
				i++;
			}
			const tok = raw.slice(start, i);
			if (first === null) {
				first = tok;
			} else if (out === null) {
				if (tok !== first) out = [first, tok];
			} else if (seen !== null) {
				if (!seen.has(tok)) {
					seen.add(tok);
					out.push(tok);
				}
			} else if (out.indexOf(tok) === -1) {
				out.push(tok);
				if (out.length >= 64) seen = new Set(out);
			}
		}
		return out !== null ? out : first !== null ? [first] : [];
	}

	private setTokens(tokens: string[]): void {
		const len = tokens.length;
		if (len === 0) {
			if (this.element.hasAttribute(this.attributeName)) {
				this.element.setAttribute(this.attributeName, '');
			}
		} else {
			let out = tokens[0];
			for (let i = 1; i < len; i++) out += ' ' + tokens[i];
			this.element.setAttribute(this.attributeName, out);
		}
	}

	get length(): number {
		return this.getTokens().length;
	}

	get value(): string {
		return this.element.getAttribute(this.attributeName) ?? '';
	}

	set value(v: string) {
		this.element.setAttribute(this.attributeName, String(v));
	}

	item(index: number): string | null {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : -1;
		const tokens = this.getTokens();
		return idx >= 0 && idx < tokens.length ? tokens[idx] : null;
	}

	contains(token: string): boolean {
		const raw = this.element.getAttribute(this.attributeName);
		if (!raw) return false;
		const needle = String(token);
		if (!needle || hasTokenWhitespace(needle)) return false;
		const rawLen = raw.length;
		const needleLen = needle.length;
		let pos = raw.indexOf(needle);
		while (pos !== -1) {
			let leftOk = pos === 0;
			if (!leftOk) {
				const lc = raw.charCodeAt(pos - 1);
				leftOk = lc === 32 || lc === 9 || lc === 10 || lc === 12 || lc === 13;
			}
			if (leftOk) {
				const end = pos + needleLen;
				if (end === rawLen) return true;
				const rc = raw.charCodeAt(end);
				if (rc === 32 || rc === 9 || rc === 10 || rc === 12 || rc === 13) {
					return true;
				}
			}
			pos = raw.indexOf(needle, pos + 1);
		}
		return false;
	}

	private validateToken(raw: string): string {
		const token = String(raw);
		if (!token) {
			throw new DOMException(
				`The token provided must not be empty for ${this.attributeName}.`,
				'SyntaxError',
			);
		}
		if (hasTokenWhitespace(token)) {
			throw new DOMException(
				`Invalid token '${token}' for ${this.attributeName}`,
				'InvalidCharacterError',
			);
		}
		return token;
	}

	add(...tokens: string[]): void {
		const current = this.getTokens();
		let changed = false;
		for (const raw of tokens) {
			const token = this.validateToken(raw);
			if (!current.includes(token)) {
				current.push(token);
				changed = true;
			}
		}
		if (changed) this.setTokens(current);
	}

	remove(...tokens: string[]): void {
		const tLen = tokens.length;
		if (tLen === 0) return;
		if (tLen === 1) {
			const token = this.validateToken(tokens[0]);
			const current = this.getTokens();
			const idx = current.indexOf(token);
			if (idx >= 0) {
				current.splice(idx, 1);
				this.setTokens(current);
			}
			return;
		}
		const current = this.getTokens();
		const cLen = current.length;
		if (tLen <= 4) {
			const validated = new Array<string>(tLen);
			for (let i = 0; i < tLen; i++)
				validated[i] = this.validateToken(tokens[i]);
			let next: string[] | null = null;
			for (let i = 0; i < cLen; i++) {
				const cur = current[i];
				let drop = false;
				for (let j = 0; j < tLen; j++) {
					if (cur === validated[j]) {
						drop = true;
						break;
					}
				}
				if (drop) {
					if (next === null) next = current.slice(0, i);
				} else if (next !== null) {
					next.push(cur);
				}
			}
			if (next !== null) this.setTokens(next);
			return;
		}
		const removeSet = new Set<string>();
		for (const raw of tokens) {
			removeSet.add(this.validateToken(raw));
		}
		const next = current.filter((t) => !removeSet.has(t));
		if (next.length !== cLen) this.setTokens(next);
	}

	toggle(token: string, force?: boolean): boolean {
		const tok = this.validateToken(token);
		const current = this.getTokens();
		const idx = current.indexOf(tok);
		const has = idx >= 0;
		if (force !== undefined) {
			if (force) {
				if (!has) {
					current.push(tok);
					this.setTokens(current);
				}
				return true;
			}
			if (has) {
				current.splice(idx, 1);
				this.setTokens(current);
			}
			return false;
		}
		if (has) {
			current.splice(idx, 1);
			this.setTokens(current);
			return false;
		}
		current.push(tok);
		this.setTokens(current);
		return true;
	}

	replace(oldToken: string, newToken: string): boolean {
		const oldTok = String(oldToken);
		const newTok = String(newToken);
		if (!oldTok || !newTok) {
			throw new DOMException(
				'The token provided must not be empty.',
				'SyntaxError',
			);
		}
		if (hasTokenWhitespace(oldTok) || hasTokenWhitespace(newTok)) {
			throw new DOMException('Invalid token', 'InvalidCharacterError');
		}
		const current = this.getTokens();
		const idx = current.indexOf(oldTok);
		if (idx < 0) return false;
		if (oldTok !== newTok) {
			const dupIdx = current.indexOf(newTok);
			if (dupIdx < 0) {
				current[idx] = newTok;
			} else if (dupIdx < idx) {
				current.splice(idx, 1);
			} else {
				current[idx] = newTok;
				current.splice(dupIdx, 1);
			}
		}
		this.setTokens(current);
		return true;
	}

	supports(token: string): boolean {
		const raw = typeof token === 'string' ? token : String(token);
		if (!this.supportedTokens) {
			if (this.attributeName === 'rel') {
				return (
					isLinkRelSupportedToken(raw) ||
					isLinkRelSupportedToken(raw.toLowerCase())
				);
			}
			throw new TypeError(
				`${this.attributeName} does not define supported tokens`,
			);
		}
		return (
			this.supportedTokens.has(raw) ||
			this.supportedTokens.has(raw.toLowerCase())
		);
	}

	forEach(
		callback: (value: string, index: number, list: this) => void,
		thisArg?: unknown,
	): void {
		const tokens = this.getTokens();
		for (let i = 0; i < tokens.length; i++) {
			callback.call(thisArg, tokens[i], i, this);
		}
	}

	entries(): IterableIterator<[number, string]> {
		return this.getTokens().entries();
	}

	keys(): IterableIterator<number> {
		return this.getTokens().keys();
	}

	values(): IterableIterator<string> {
		return this.getTokens().values();
	}

	toString(): string {
		return this.value;
	}

	[Symbol.iterator](): Iterator<string> {
		return this.getTokens()[Symbol.iterator]();
	}
}

export interface ValidityFlags {
	badInput: boolean;
	customError: boolean;
	patternMismatch: boolean;
	rangeOverflow: boolean;
	rangeUnderflow: boolean;
	stepMismatch: boolean;
	tooLong: boolean;
	tooShort: boolean;
	typeMismatch: boolean;
	valueMissing: boolean;
}

export class VirtualValidityState {
	get [Symbol.toStringTag](): string {
		return 'ValidityState';
	}
	constructor(private readonly evaluate: () => ValidityFlags) {}

	get badInput(): boolean {
		return this.evaluate().badInput;
	}

	get customError(): boolean {
		return this.evaluate().customError;
	}

	get patternMismatch(): boolean {
		return this.evaluate().patternMismatch;
	}

	get rangeOverflow(): boolean {
		return this.evaluate().rangeOverflow;
	}

	get rangeUnderflow(): boolean {
		return this.evaluate().rangeUnderflow;
	}

	get stepMismatch(): boolean {
		return this.evaluate().stepMismatch;
	}

	get tooLong(): boolean {
		return this.evaluate().tooLong;
	}

	get tooShort(): boolean {
		return this.evaluate().tooShort;
	}

	get typeMismatch(): boolean {
		return this.evaluate().typeMismatch;
	}

	get valueMissing(): boolean {
		return this.evaluate().valueMissing;
	}

	get valid(): boolean {
		const f = this.evaluate();
		return !(
			f.badInput ||
			f.customError ||
			f.patternMismatch ||
			f.rangeOverflow ||
			f.rangeUnderflow ||
			f.stepMismatch ||
			f.tooLong ||
			f.tooShort ||
			f.typeMismatch ||
			f.valueMissing
		);
	}
}

function emptyValidityFlags(): ValidityFlags {
	return {
		badInput: false,
		customError: false,
		patternMismatch: false,
		rangeOverflow: false,
		rangeUnderflow: false,
		stepMismatch: false,
		tooLong: false,
		tooShort: false,
		typeMismatch: false,
		valueMissing: false,
	};
}

function formatValidationMessage(
	flags: ValidityFlags,
	customMessage: string,
): string {
	if (flags.customError) return customMessage;
	if (flags.valueMissing) return 'Please fill out this field.';
	if (flags.typeMismatch) return 'Please enter a valid value.';
	if (flags.patternMismatch) return 'Please match the requested format.';
	if (flags.tooShort) return 'Value is too short.';
	if (flags.tooLong) return 'Value is too long.';
	if (flags.rangeUnderflow) return 'Value is below the minimum.';
	if (flags.rangeOverflow) return 'Value is above the maximum.';
	if (flags.stepMismatch) return 'Please enter a valid step value.';
	if (flags.badInput) return 'Please enter a valid input.';
	return '';
}

export interface VirtualFileLike {
	readonly name: string;
	readonly size: number;
	readonly type: string;
	readonly lastModified: number;
}

export class VirtualFileList implements Iterable<VirtualFileLike> {
	get [Symbol.toStringTag](): string {
		return 'FileList';
	}
	private readonly items: VirtualFileLike[];

	constructor(files: Iterable<VirtualFileLike> = []) {
		this.items = Array.from(files);
	}

	get length(): number {
		return this.items.length;
	}

	item(index: number): VirtualFileLike | null {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : -1;
		return idx >= 0 && idx < this.items.length ? this.items[idx] : null;
	}

	[Symbol.iterator](): Iterator<VirtualFileLike> {
		return this.items[Symbol.iterator]();
	}
}

export interface VirtualStyleSheet {
	readonly type: string;
	readonly href: string | null;
	readonly ownerNode: VirtualElement;
	readonly title: string | null;
	readonly media: string;
	readonly cssRules: readonly VirtualCSSRule[];
	readonly rules: readonly VirtualCSSRule[];
	readonly ownerRule: VirtualCSSRule | null;
	disabled: boolean;
	insertRule(rule: string, index?: number): number;
	deleteRule(index: number): void;
	addRule(selector?: string, style?: string, index?: number): number;
	removeRule(index?: number): void;
	replaceSync(text: string): void;
	replace(text: string): Promise<VirtualStyleSheet>;
}

function createElementStyleSheet(
	owner: VirtualHTMLLinkElement | VirtualHTMLStyleElement,
	syncToTextContent: boolean,
): VirtualStyleSheet {
	const cssSheet = new VirtualCSSStyleSheet({
		href: owner instanceof VirtualHTMLLinkElement ? owner.href : null,
		title: owner.title || null,
		media: owner.media,
		disabled: owner.disabled,
	});
	let syncedText: string | null = null;
	const syncFromElement = (): void => {
		if (!syncToTextContent) return;
		const cur = owner.textContent ?? '';
		if (cur !== syncedText) {
			cssSheet.replaceSync(cur);
			syncedText = cur;
		}
	};
	const syncToElement = (): void => {
		if (!syncToTextContent) return;
		const rules = cssSheet.cssRules;
		let next = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) next += '\n';
			next += rules[i].cssText;
		}
		syncedText = next;
		owner.textContent = next;
	};
	const sheet: VirtualStyleSheet = {
		type: 'text/css',
		get href(): string | null {
			return owner instanceof VirtualHTMLLinkElement ? owner.href : null;
		},
		ownerNode: owner,
		get title(): string | null {
			return owner.title || null;
		},
		get media(): string {
			return owner.media;
		},
		get disabled(): boolean {
			return owner.disabled;
		},
		set disabled(value: boolean) {
			const flag = Boolean(value);
			cssSheet.disabled = flag;
			if (owner.disabled !== flag) {
				owner.disabled = flag;
			}
		},
		ownerRule: null,
		get cssRules(): readonly VirtualCSSRule[] {
			syncFromElement();
			return cssSheet.cssRules;
		},
		get rules(): readonly VirtualCSSRule[] {
			syncFromElement();
			return cssSheet.rules;
		},
		insertRule(rule: string, index = 0): number {
			syncFromElement();
			const insertedAt = cssSheet.insertRule(rule, index);
			syncToElement();
			return insertedAt;
		},
		deleteRule(index: number): void {
			syncFromElement();
			cssSheet.deleteRule(index);
			syncToElement();
		},
		addRule(selector = '', style = '', index?: number): number {
			syncFromElement();
			const ret = cssSheet.addRule(selector, style, index);
			syncToElement();
			return ret;
		},
		removeRule(index = 0): void {
			syncFromElement();
			cssSheet.removeRule(index);
			syncToElement();
		},
		replaceSync(_text: string): void {
			throw new DOMException(
				"Failed to execute 'replaceSync' on 'CSSStyleSheet': Can't call replaceSync on non-constructed CSSStyleSheets.",
				'NotAllowedError',
			);
		},
		replace(_text: string): Promise<VirtualStyleSheet> {
			return Promise.reject(
				new DOMException(
					"Failed to execute 'replace' on 'CSSStyleSheet': Can't call replace on non-constructed CSSStyleSheets.",
					'NotAllowedError',
				),
			);
		},
	};
	Object.setPrototypeOf(sheet, VirtualCSSStyleSheet.prototype);
	return sheet;
}

function isNaturallyFocusableTag(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'input' ||
		tag === 'select' ||
		tag === 'textarea' ||
		tag === 'iframe' ||
		tag === 'summary'
	);
}

function isValidDirValue(raw: string): boolean {
	return raw === 'ltr' || raw === 'rtl' || raw === 'auto';
}

function cloneClonableShadowRoot(
	source: VirtualElement,
	target: VirtualElement,
): void {
	const sr = source._vdomShadowRoot;
	if (!sr?.clonable) return;
	const clonedSr = target.attachShadow({
		mode: sr.mode,
		delegatesFocus: sr.delegatesFocus,
		slotAssignment: sr.slotAssignment,
		clonable: true,
		serializable: sr.serializable,
		_declarative: sr._declarative,
	});
	for (const srChild of sr.childNodes) {
		clonedSr.appendChild(srChild.cloneNode(true));
	}
}

export class VirtualHTMLElement extends VirtualElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLElement';
	}
	get title(): string {
		return this.getAttribute('title') ?? '';
	}

	set title(value: string) {
		this.setAttribute('title', String(value));
	}

	get lang(): string {
		return this.getAttribute('lang') ?? '';
	}

	set lang(value: string) {
		this.setAttribute('lang', String(value));
	}

	get dir(): string {
		const attr = this.getAttribute('dir');
		if (!attr) return '';
		if (isValidDirValue(attr)) return attr;
		const len = attr.length;
		if (len !== 3 && len !== 4) return '';
		const raw = attr.toLowerCase();
		return isValidDirValue(raw) ? raw : '';
	}

	set dir(value: string) {
		this.setAttribute('dir', String(value));
	}

	get hidden(): boolean {
		return this.hasAttribute('hidden');
	}

	set hidden(value: boolean) {
		setBooleanAttribute(this, 'hidden', Boolean(value));
	}

	get tabIndex(): number {
		const raw = this.getAttribute('tabindex');
		if (raw !== null) {
			const parsed = Number.parseInt(raw, 10);
			if (Number.isFinite(parsed)) return parsed;
		}
		if (isNaturallyFocusableTag(this.localName)) return 0;
		if (this.localName === 'a' && this.hasAttribute('href')) return 0;
		return -1;
	}

	set tabIndex(value: number) {
		const n = Number(value);
		this.setAttribute(
			'tabindex',
			String(Number.isFinite(n) ? Math.trunc(n) : 0),
		);
	}

	get accessKey(): string {
		return this.getAttribute('accesskey') ?? '';
	}

	set accessKey(value: string) {
		this.setAttribute('accesskey', String(value));
	}

	get draggable(): boolean {
		const raw = this.getAttribute('draggable');
		if (raw !== null) {
			const len = raw.length;
			if (len === 4) {
				if (raw === 'true') return true;
				const c0 = raw.charCodeAt(0);
				const c1 = raw.charCodeAt(1);
				const c2 = raw.charCodeAt(2);
				const c3 = raw.charCodeAt(3);
				if (
					(c0 === 116 || c0 === 84) &&
					(c1 === 114 || c1 === 82) &&
					(c2 === 117 || c2 === 85) &&
					(c3 === 101 || c3 === 69)
				)
					return true;
			} else if (len === 5) {
				if (raw === 'false') return false;
				const c0 = raw.charCodeAt(0);
				const c1 = raw.charCodeAt(1);
				const c2 = raw.charCodeAt(2);
				const c3 = raw.charCodeAt(3);
				const c4 = raw.charCodeAt(4);
				if (
					(c0 === 102 || c0 === 70) &&
					(c1 === 97 || c1 === 65) &&
					(c2 === 108 || c2 === 76) &&
					(c3 === 115 || c3 === 83) &&
					(c4 === 101 || c4 === 69)
				)
					return false;
			}
		}
		if (this.localName === 'img') return true;
		if (this.localName === 'a' && this.hasAttribute('href')) return true;
		return false;
	}

	set draggable(value: boolean) {
		this.setAttribute('draggable', value ? 'true' : 'false');
	}

	get contentEditable(): string {
		const raw = this.getAttribute('contenteditable');
		if (raw === null) return 'inherit';
		if (raw === '') return 'true';
		const len = raw.length;
		if (len === 4) {
			if (raw === 'true') return 'true';
			const c0 = raw.charCodeAt(0);
			const c1 = raw.charCodeAt(1);
			const c2 = raw.charCodeAt(2);
			const c3 = raw.charCodeAt(3);
			if (
				(c0 === 116 || c0 === 84) &&
				(c1 === 114 || c1 === 82) &&
				(c2 === 117 || c2 === 85) &&
				(c3 === 101 || c3 === 69)
			)
				return 'true';
		} else if (len === 5) {
			if (raw === 'false') return 'false';
			const c0 = raw.charCodeAt(0);
			const c1 = raw.charCodeAt(1);
			const c2 = raw.charCodeAt(2);
			const c3 = raw.charCodeAt(3);
			const c4 = raw.charCodeAt(4);
			if (
				(c0 === 102 || c0 === 70) &&
				(c1 === 97 || c1 === 65) &&
				(c2 === 108 || c2 === 76) &&
				(c3 === 115 || c3 === 83) &&
				(c4 === 101 || c4 === 69)
			)
				return 'false';
		} else if (
			len === 14 &&
			(raw === 'plaintext-only' || raw.toLowerCase() === 'plaintext-only')
		) {
			return 'plaintext-only';
		}
		return 'inherit';
	}

	set contentEditable(value: string) {
		const str = String(value);
		const lower = str.toLowerCase();
		if (lower === 'inherit') {
			this.removeAttribute('contenteditable');
			return;
		}
		if (lower === 'true' || lower === 'false' || lower === 'plaintext-only') {
			this.setAttribute('contenteditable', lower);
			return;
		}
		throw new DOMException(
			`Invalid contentEditable value '${str}'`,
			'SyntaxError',
		);
	}

	get isContentEditable(): boolean {
		const ce = this.contentEditable;
		if (ce === 'true' || ce === 'plaintext-only') return true;
		if (ce === 'false') return false;
		const parent = this.parentElement;
		return parent instanceof VirtualHTMLElement
			? parent.isContentEditable
			: false;
	}

	get inert(): boolean {
		return this.hasAttribute('inert');
	}

	set inert(value: boolean) {
		setBooleanAttribute(this, 'inert', Boolean(value));
	}

	get nonce(): string {
		return this.getAttribute('nonce') ?? '';
	}

	set nonce(value: string) {
		this.setAttribute('nonce', String(value));
	}

	get autofocus(): boolean {
		return this.hasAttribute('autofocus');
	}

	set autofocus(value: boolean) {
		setBooleanAttribute(this, 'autofocus', Boolean(value));
	}

	get spellcheck(): boolean {
		const raw = this.getAttribute('spellcheck');
		if (raw !== null && isAsciiFalse(raw)) return false;
		return true;
	}

	set spellcheck(value: boolean) {
		this.setAttribute('spellcheck', value ? 'true' : 'false');
	}

	get innerText(): string {
		return this.textContent;
	}

	set innerText(value: string) {
		super.innerText = value;
	}

	get role(): string | null {
		return this.getAttribute('role');
	}

	set role(value: string | null) {
		if (value === null || value === undefined) this.removeAttribute('role');
		else this.setAttribute('role', String(value));
	}

	get ariaLabel(): string | null {
		return this.getAttribute('aria-label');
	}

	set ariaLabel(value: string | null) {
		if (value === null || value === undefined) {
			this.removeAttribute('aria-label');
		} else {
			this.setAttribute('aria-label', String(value));
		}
	}

	get ariaHidden(): string | null {
		return this.getAttribute('aria-hidden');
	}

	set ariaHidden(value: string | null) {
		if (value === null || value === undefined) {
			this.removeAttribute('aria-hidden');
		} else {
			this.setAttribute('aria-hidden', String(value));
		}
	}

	get offsetWidth(): number {
		const geom = this.ownerDocument?._readGeometry(this.nodeId);
		if (geom) return Math.round(geom.offsetWidth ?? geom.width);
		return Math.round(this.getBoundingClientRect().width);
	}

	get offsetHeight(): number {
		const geom = this.ownerDocument?._readGeometry(this.nodeId);
		if (geom) return Math.round(geom.offsetHeight ?? geom.height);
		return Math.round(this.getBoundingClientRect().height);
	}

	private _getComputedPosition(
		el: VirtualElement,
		doc: VirtualDocument | null | undefined,
	): string {
		let pos = '';
		try {
			const win = doc?._windowObject as {
				getComputedStyle?: (target: VirtualElement) => {
					getPropertyValue?: (name: string) => string;
					position?: string;
				} | null;
			} | null;
			const cs = win?.getComputedStyle?.(el);
			const computedPos = cs?.getPropertyValue?.('position') ?? cs?.position;
			if (typeof computedPos === 'string') {
				pos =
					computedPos === '' ||
					computedPos === 'static' ||
					computedPos === 'relative' ||
					computedPos === 'absolute' ||
					computedPos === 'fixed' ||
					computedPos === 'sticky'
						? computedPos
						: computedPos.trim().toLowerCase();
			}
		} catch {
			// Fall back to inline style below.
		}
		if (!pos) {
			const rawPos = el.style.getPropertyValue('position');
			pos =
				rawPos === '' ||
				rawPos === 'static' ||
				rawPos === 'relative' ||
				rawPos === 'absolute' ||
				rawPos === 'fixed' ||
				rawPos === 'sticky'
					? rawPos
					: rawPos.trim().toLowerCase();
		}
		return pos;
	}

	get offsetTop(): number {
		const doc = this._ownerDocument ?? this.ownerDocument;
		const geom = doc?._readGeometry(this.nodeId);
		if (!geom) return Math.round(this.getBoundingClientRect().top);
		const parent = this.offsetParent;
		const hostParentId = geom.offsetParentNodeId;
		const hostParentMatches =
			hostParentId !== undefined &&
			(parent ? hostParentId === parent.nodeId : hostParentId === null);
		if (hostParentMatches && geom.offsetTop !== undefined) {
			return Math.round(geom.offsetTop);
		}
		if (parent) {
			const parentGeom = doc?._readGeometry(parent.nodeId);
			if (parentGeom) {
				return Math.round(
					(geom.top ?? geom.y) - (parentGeom.top ?? parentGeom.y),
				);
			}
		}
		return Math.round(geom.offsetTop ?? geom.top ?? geom.y);
	}

	get offsetLeft(): number {
		const doc = this._ownerDocument ?? this.ownerDocument;
		const geom = doc?._readGeometry(this.nodeId);
		if (!geom) return Math.round(this.getBoundingClientRect().left);
		const parent = this.offsetParent;
		const hostParentId = geom.offsetParentNodeId;
		const hostParentMatches =
			hostParentId !== undefined &&
			(parent ? hostParentId === parent.nodeId : hostParentId === null);
		if (hostParentMatches && geom.offsetLeft !== undefined) {
			return Math.round(geom.offsetLeft);
		}
		if (parent) {
			const parentGeom = doc?._readGeometry(parent.nodeId);
			if (parentGeom) {
				return Math.round(
					(geom.left ?? geom.x) - (parentGeom.left ?? parentGeom.x),
				);
			}
		}
		return Math.round(geom.offsetLeft ?? geom.left ?? geom.x);
	}

	get offsetParent(): VirtualElement | null {
		if (!this.isConnected || this.hidden) return null;
		const doc = this._ownerDocument ?? this.ownerDocument;
		const geom = doc?._readGeometry(this.nodeId);
		if (
			geom &&
			'offsetParentNodeId' in geom &&
			geom.offsetParentNodeId !== undefined
		) {
			const id = geom.offsetParentNodeId;
			if (id === null || id <= 0) {
				const staleHiddenOffsetParent =
					!this._isHiddenInTree() && this._hasPendingDisplayShowInTree();
				if (!staleHiddenOffsetParent) {
					return null;
				}
			} else {
				const node = doc?.getNodeById(id) ?? null;
				if (!(node instanceof VirtualElement)) return null;
				let ancestor: VirtualElement | null = this.parentElement;
				let isActualAncestor = false;
				while (ancestor) {
					if (ancestor === node) {
						isActualAncestor = true;
						break;
					}
					const tag = ancestor.localName;
					if (tag === 'body' || tag === 'html') break;
					const pos = this._getComputedPosition(ancestor, doc);
					if (
						pos === 'absolute' ||
						pos === 'relative' ||
						pos === 'fixed' ||
						pos === 'sticky'
					) {
						return ancestor;
					}
					ancestor = ancestor.parentElement;
				}
				if (isActualAncestor) {
					return node;
				}
				// Cached offsetParentNodeId is stale (no longer an ancestor of this
				// element after a reparent before the next host layout sync); fall
				// through to the CSSOM View spec ancestor walk below.
			}
		}
		// CSSOM View spec fallback when host layout geometry is unavailable.
		const selfTag = this.localName;
		if (selfTag === 'html' || selfTag === 'body') return null;
		const selfPos = this._getComputedPosition(this, doc);
		if (selfPos === 'fixed') return null;
		const selfDisp = this.style.getPropertyValue('display');
		if (isDisplayNone(selfDisp)) {
			return null;
		}
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (cur.hidden) return null;
			const disp = cur.style.getPropertyValue('display');
			if (isDisplayNone(disp)) {
				return null;
			}
			cur = cur.parentElement;
		}
		let ancestor: VirtualElement | null = this.parentElement;
		while (ancestor) {
			const tag = ancestor.localName;
			if (tag === 'body') return ancestor;
			if (tag === 'html') return null;
			const pos = this._getComputedPosition(ancestor, doc);
			if (pos && pos !== 'static') return ancestor;
			if (tag === 'td' || tag === 'th' || tag === 'table') return ancestor;
			ancestor = ancestor.parentElement;
		}
		return null;
	}

	click(): void {
		if (this.inert) return;
		this.dispatchEvent(
			new VirtualMouseEvent('click', {
				bubbles: true,
				cancelable: true,
				composed: true,
			}),
		);
	}

	focus(): void {
		if (this.inert) return;
		const sr = this._vdomShadowRoot;
		if (sr?.delegatesFocus) {
			const stack: VirtualNode[] = [];
			for (let i = sr.childNodes.length - 1; i >= 0; i--) {
				stack.push(sr.childNodes[i]);
			}
			while (stack.length > 0) {
				const node = stack.pop()!;
				if (node instanceof VirtualElement) {
					if (!isElementUnfocusable(node)) {
						(node as { focus?: () => void }).focus?.();
						return;
					}
					for (let i = node.childNodes.length - 1; i >= 0; i--) {
						stack.push(node.childNodes[i]);
					}
				}
			}
			return;
		}
		if (isElementUnfocusable(this)) return;
		const doc = this._getOwningDocument();
		let prev: VirtualElement | null = null;
		if (doc) {
			prev = docActiveElements.get(doc) ?? doc._vdomActiveElement ?? null;
			if (prev === this) return;
			docActiveElements.set(doc, this);
			doc._vdomActiveElement = this;
			if (!doc._suppressHostFocusSync && this.nodeId > 0) {
				doc._onFocusChange?.(this.nodeId, true);
			}
			if (prev) {
				prev.dispatchEvent(
					new VirtualFocusEvent('blur', {
						bubbles: false,
						cancelable: false,
						composed: true,
						relatedTarget: this,
					}),
				);
				prev.dispatchEvent(
					new VirtualFocusEvent('focusout', {
						bubbles: true,
						cancelable: false,
						composed: true,
						relatedTarget: this,
					}),
				);
			}
		}
		this.dispatchEvent(
			new VirtualFocusEvent('focus', {
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: prev,
			}),
		);
		this.dispatchEvent(
			new VirtualFocusEvent('focusin', {
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: prev,
			}),
		);
	}

	blur(): void {
		const doc = this._getOwningDocument();
		if (doc) {
			const prev = docActiveElements.get(doc) ?? doc._vdomActiveElement ?? null;
			if (prev !== this) return;
			docActiveElements.set(doc, null);
			if (doc._vdomActiveElement === this) doc._vdomActiveElement = null;
			if (!doc._suppressHostFocusSync && this.nodeId > 0) {
				doc._onFocusChange?.(this.nodeId, false);
			}
		}
		this.dispatchEvent(
			new VirtualFocusEvent('blur', {
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			}),
		);
		this.dispatchEvent(
			new VirtualFocusEvent('focusout', {
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			}),
		);
	}

	override cloneNode(deep = false): VirtualElement {
		const ownerDoc = this._getOwningDocument()!;
		if (ownerDoc._onElementCreated) {
			return VirtualElement.prototype.cloneNode.call(this, deep);
		}
		const clone = createHtmlElementForTag(ownerDoc, this.localName);
		for (const [k, v] of this._attrMap) {
			clone.setAttribute(k, v);
		}
		if (deep) {
			cloneClonableShadowRoot(this, clone);
			for (const child of this.childNodes) {
				clone.appendChild(child.cloneNode(true));
			}
		}
		return clone;
	}
}

export class VirtualHTMLAnchorElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLAnchorElement';
	}
	private _relList: VirtualAttributeTokenList | null = null;

	get href(): string {
		const raw = this.getAttribute('href');
		if (raw === null) return '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set href(value: string) {
		this.setAttribute('href', String(value));
	}

	private getParsedUrl(): URL | null {
		return parseUrlOrNull(this.ownerDocument, this.getAttribute('href'));
	}

	private mutateUrl(mutator: (url: URL) => void): void {
		const url = this.getParsedUrl();
		if (!url) return;
		try {
			mutator(url);
			this.setAttribute('href', url.href);
		} catch {
			// Invalid URL part assignments are ignored per HTMLHyperlinkElementUtils.
		}
	}

	get protocol(): string {
		return this.getParsedUrl()?.protocol ?? ':';
	}

	set protocol(value: string) {
		this.mutateUrl((u) => {
			u.protocol = String(value);
		});
	}

	get host(): string {
		return this.getParsedUrl()?.host ?? '';
	}

	set host(value: string) {
		this.mutateUrl((u) => {
			u.host = String(value);
		});
	}

	get hostname(): string {
		return this.getParsedUrl()?.hostname ?? '';
	}

	set hostname(value: string) {
		this.mutateUrl((u) => {
			u.hostname = String(value);
		});
	}

	get port(): string {
		return this.getParsedUrl()?.port ?? '';
	}

	set port(value: string) {
		this.mutateUrl((u) => {
			u.port = String(value);
		});
	}

	get pathname(): string {
		return this.getParsedUrl()?.pathname ?? '';
	}

	set pathname(value: string) {
		this.mutateUrl((u) => {
			u.pathname = String(value);
		});
	}

	get search(): string {
		return this.getParsedUrl()?.search ?? '';
	}

	set search(value: string) {
		this.mutateUrl((u) => {
			u.search = String(value);
		});
	}

	get hash(): string {
		return this.getParsedUrl()?.hash ?? '';
	}

	set hash(value: string) {
		this.mutateUrl((u) => {
			u.hash = String(value);
		});
	}

	get origin(): string {
		return this.getParsedUrl()?.origin ?? '';
	}

	get username(): string {
		return this.getParsedUrl()?.username ?? '';
	}

	set username(value: string) {
		this.mutateUrl((u) => {
			u.username = String(value);
		});
	}

	get password(): string {
		return this.getParsedUrl()?.password ?? '';
	}

	set password(value: string) {
		this.mutateUrl((u) => {
			u.password = String(value);
		});
	}

	get target(): string {
		return this.getAttribute('target') ?? '';
	}

	set target(value: string) {
		this.setAttribute('target', String(value));
	}

	get download(): string {
		return this.getAttribute('download') ?? '';
	}

	set download(value: string) {
		this.setAttribute('download', String(value));
	}

	get rel(): string {
		return this.getAttribute('rel') ?? '';
	}

	set rel(value: string) {
		this.setAttribute('rel', String(value));
	}

	get relList(): VirtualAttributeTokenList {
		if (!this._relList) {
			this._relList = new VirtualAttributeTokenList(this, 'rel');
		}
		return this._relList;
	}

	get referrerPolicy(): string {
		return getReferrerPolicy(this.getAttribute('referrerpolicy'));
	}

	set referrerPolicy(value: string) {
		this.setAttribute('referrerpolicy', String(value));
	}

	get type(): string {
		return this.getAttribute('type') ?? '';
	}

	set type(value: string) {
		this.setAttribute('type', String(value));
	}

	get hreflang(): string {
		return this.getAttribute('hreflang') ?? '';
	}

	set hreflang(value: string) {
		this.setAttribute('hreflang', String(value));
	}

	get ping(): string {
		return this.getAttribute('ping') ?? '';
	}

	set ping(value: string) {
		this.setAttribute('ping', String(value));
	}

	get text(): string {
		return this.textContent;
	}

	set text(value: string) {
		this.textContent = String(value);
	}

	toString(): string {
		return this.href;
	}

	override click(): void {
		if (this.inert) return;
		const ev = new VirtualMouseEvent('click', {
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		this.dispatchEvent(ev);
	}

	/** @internal */
	override _onDefaultEventAction(event: VirtualEvent): void {
		if (
			event.type === 'click' &&
			!event.isTrusted &&
			this.hasAttribute('href') &&
			this._ownerDocument
		) {
			docAnchorHooks.get(this._ownerDocument)?.(this);
		}
		super._onDefaultEventAction(event);
	}
}

function isKnownInputType(type: string): boolean {
	switch (type) {
		case 'hidden':
		case 'text':
		case 'search':
		case 'tel':
		case 'url':
		case 'email':
		case 'password':
		case 'date':
		case 'month':
		case 'week':
		case 'time':
		case 'datetime-local':
		case 'number':
		case 'range':
		case 'color':
		case 'checkbox':
		case 'radio':
		case 'file':
		case 'submit':
		case 'image':
		case 'reset':
		case 'button':
			return true;
		default:
			return false;
	}
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*$/;
const INPUT_PATTERN_CACHE_MAX = 256;
const INPUT_PATTERN_CACHE_EVICT_BATCH = Math.max(
	1,
	INPUT_PATTERN_CACHE_MAX >> 3,
);
const inputPatternRegexCache = new Map<string, RegExp | null>();

const isTextConstraintType = (t: string): boolean =>
	t === 'text' ||
	t === 'search' ||
	t === 'url' ||
	t === 'tel' ||
	t === 'email' ||
	t === 'password';

const RE_DATE = /^(\d{4,})-(\d{2})-(\d{2})$/;
const RE_TIME = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;
const RE_MONTH = /^(\d{4,})-(\d{2})$/;
const RE_WEEK = /^(\d{4,})-W(\d{2})$/;
const RE_DATETIME_LOCAL =
	/^(\d{4,})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

function parseTemporalMs(msStr: string | undefined): number {
	if (!msStr) return 0;
	if (msStr.length === 1) return +msStr * 100;
	if (msStr.length === 2) return +msStr * 10;
	return +msStr;
}

function parseTemporalComparable(type: string, raw: string): number | null {
	if (type === 'date') {
		const m = RE_DATE.exec(raw);
		if (!m) return null;
		const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
		return Number.isFinite(ms) ? ms : null;
	}
	if (type === 'time') {
		const m = RE_TIME.exec(raw);
		if (!m) return null;
		const h = +m[1];
		const min = +m[2];
		const s = m[3] ? +m[3] : 0;
		if (h > 23 || min > 59 || s > 59) return null;
		return ((h * 60 + min) * 60 + s) * 1000 + parseTemporalMs(m[4]);
	}
	if (type === 'month') {
		const m = RE_MONTH.exec(raw);
		if (!m) return null;
		const mon = +m[2];
		if (mon < 1 || mon > 12) return null;
		return +m[1] * 12 + (mon - 1);
	}
	if (type === 'week') {
		const m = RE_WEEK.exec(raw);
		if (!m) return null;
		const w = +m[2];
		if (w < 1 || w > 53) return null;
		return +m[1] * 100 + w;
	}
	if (type === 'datetime-local') {
		const m = RE_DATETIME_LOCAL.exec(raw);
		if (!m) return null;
		const h = +m[4];
		const min = +m[5];
		const s = m[6] ? +m[6] : 0;
		if (h > 23 || min > 59 || s > 59) return null;
		const dateMs = Date.UTC(+m[1], +m[2] - 1, +m[3]);
		if (!Number.isFinite(dateMs)) return null;
		return dateMs + ((h * 60 + min) * 60 + s) * 1000 + parseTemporalMs(m[7]);
	}
	return null;
}

function getCompiledInputPattern(pattern: string): RegExp | null {
	let re = inputPatternRegexCache.get(pattern);
	if (re === undefined) {
		try {
			re = new RegExp(`^(?:${pattern})$`);
		} catch {
			// Invalid regex patterns are ignored per HTML specification.
			re = null;
		}
		if (inputPatternRegexCache.size >= INPUT_PATTERN_CACHE_MAX) {
			let removed = 0;
			for (const oldest of inputPatternRegexCache.keys()) {
				inputPatternRegexCache.delete(oldest);
				if (++removed >= INPUT_PATTERN_CACHE_EVICT_BATCH) break;
			}
		}
		inputPatternRegexCache.set(pattern, re);
	}
	return re;
}

const isSelectionInputType = (t: string): boolean =>
	t === 'text' ||
	t === 'search' ||
	t === 'url' ||
	t === 'tel' ||
	t === 'password';

function assertSelectionInputType(input: VirtualHTMLInputElement): void {
	if (!isSelectionInputType(input.type)) {
		throw new DOMException(
			`Failed to execute selection API on 'HTMLInputElement': The input element's type ('${input.type}') does not support selection.`,
			'InvalidStateError',
		);
	}
}

function stripAsciiNewlines(raw: string): string {
	if (raw.indexOf('\r') === -1 && raw.indexOf('\n') === -1) return raw;
	let out = '';
	let last = 0;
	const len = raw.length;
	for (let i = 0; i < len; i++) {
		const c = raw.charCodeAt(i);
		if (c === 10 || c === 13) {
			out += raw.slice(last, i);
			last = i + 1;
		}
	}
	return last === 0 ? raw : out + raw.slice(last);
}

function stripAsciiWhitespaceAndNewlines(raw: string): string {
	const noNewlines = stripAsciiNewlines(raw);
	let start = 0;
	let end = noNewlines.length;
	while (start < end) {
		const c = noNewlines.charCodeAt(start);
		if (c === 32 || c === 9 || c === 12 || c === 10 || c === 13) start++;
		else break;
	}
	while (end > start) {
		const c = noNewlines.charCodeAt(end - 1);
		if (c === 32 || c === 9 || c === 12 || c === 10 || c === 13) end--;
		else break;
	}
	return start === 0 && end === noNewlines.length
		? noNewlines
		: noNewlines.slice(start, end);
}

const DATE_INPUT_RE = /^(\d{4,})-(\d{2})-(\d{2})$/;

function parseDateInputValue(raw: string): number {
	let year: number;
	let month: number;
	let day: number;
	if (
		raw.length === 10 &&
		raw.charCodeAt(4) === 45 &&
		raw.charCodeAt(7) === 45
	) {
		const y0 = raw.charCodeAt(0) - 48;
		const y1 = raw.charCodeAt(1) - 48;
		const y2 = raw.charCodeAt(2) - 48;
		const y3 = raw.charCodeAt(3) - 48;
		const m0 = raw.charCodeAt(5) - 48;
		const m1 = raw.charCodeAt(6) - 48;
		const d0 = raw.charCodeAt(8) - 48;
		const d1 = raw.charCodeAt(9) - 48;
		if (
			y0 < 0 ||
			y0 > 9 ||
			y1 < 0 ||
			y1 > 9 ||
			y2 < 0 ||
			y2 > 9 ||
			y3 < 0 ||
			y3 > 9 ||
			m0 < 0 ||
			m0 > 9 ||
			m1 < 0 ||
			m1 > 9 ||
			d0 < 0 ||
			d0 > 9 ||
			d1 < 0 ||
			d1 > 9
		) {
			return Number.NaN;
		}
		year = y0 * 1000 + y1 * 100 + y2 * 10 + y3;
		month = m0 * 10 + m1;
		day = d0 * 10 + d1;
	} else if (raw.length >= 10) {
		const m = DATE_INPUT_RE.exec(raw);
		if (!m) return Number.NaN;
		year = Number(m[1]);
		month = Number(m[2]);
		day = Number(m[3]);
	} else {
		return Number.NaN;
	}
	if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
		return Number.NaN;
	}
	const d = new Date(0);
	d.setUTCFullYear(year, month - 1, day);
	if (
		d.getUTCFullYear() !== year ||
		d.getUTCMonth() !== month - 1 ||
		d.getUTCDate() !== day
	) {
		return Number.NaN;
	}
	return d.getTime();
}

const DIGIT_LUT: string[] = new Array(100);
for (let i = 0; i < 10; i++) DIGIT_LUT[i] = '0' + i;
for (let i = 10; i < 100; i++) DIGIT_LUT[i] = '' + i;

function formatDateInputValue(d: Date): string {
	const y = d.getUTCFullYear();
	const year =
		y >= 1000
			? String(y)
			: y >= 100
				? '0' + y
				: y >= 10
					? '00' + y
					: y >= 0
						? '000' + y
						: String(y).padStart(4, '0');
	return `${year}-${DIGIT_LUT[d.getUTCMonth() + 1]}-${DIGIT_LUT[d.getUTCDate()]}`;
}

export class VirtualHTMLInputElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLInputElement';
	}
	private _dirtyValue = false;
	private _value = '';
	private _dirtyChecked = false;
	private _checked = false;
	private _customValidity = '';
	private _files: VirtualFileList = new VirtualFileList();
	private _selectionStart = 0;
	private _selectionEnd = 0;
	private _selectionDirection: 'forward' | 'backward' | 'none' = 'none';
	private _validity: VirtualValidityState | null = null;
	indeterminate = false;

	get type(): string {
		const attr = this.getAttribute('type');
		if (!attr) return 'text';
		if (isKnownInputType(attr)) return attr;
		const raw = attr.toLowerCase();
		return isKnownInputType(raw) ? raw : 'text';
	}

	set type(value: string) {
		this.setAttribute('type', String(value));
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get defaultValue(): string {
		return this.getAttribute('value') ?? '';
	}

	set defaultValue(value: string) {
		this.setAttribute('value', String(value));
	}

	private _sanitizeInputValue(raw: string): string {
		const t = this.type;
		if (t === 'text' || t === 'search' || t === 'tel' || t === 'password') {
			return stripAsciiNewlines(raw);
		}
		if (t === 'email' || t === 'url') {
			return stripAsciiWhitespaceAndNewlines(raw);
		}
		if (t === 'color') {
			if (raw.length !== 7 || raw.charCodeAt(0) !== 35) return '#000000';
			let needsLower = false;
			for (let k = 1; k < 7; k++) {
				const c = raw.charCodeAt(k);
				if (c >= 48 && c <= 57) continue;
				if (c >= 97 && c <= 102) continue;
				if (c >= 65 && c <= 70) {
					needsLower = true;
					continue;
				}
				return '#000000';
			}
			return needsLower ? raw.toLowerCase() : raw;
		}
		if (t === 'date') {
			return Number.isNaN(parseDateInputValue(raw)) ? '' : raw;
		}
		if (t === 'number') {
			const trimmed = raw.trim();
			if (!trimmed) return '';
			const n = Number(trimmed);
			return Number.isFinite(n) ? trimmed : '';
		}
		if (t === 'range') {
			const minAttr = this.getAttribute('min');
			const maxAttr = this.getAttribute('max');
			const minVal =
				minAttr !== null && Number.isFinite(Number(minAttr))
					? Number(minAttr)
					: 0;
			const maxParsed =
				maxAttr !== null && Number.isFinite(Number(maxAttr))
					? Number(maxAttr)
					: 100;
			const maxVal = maxParsed < minVal ? minVal : maxParsed;
			const defVal = maxVal < minVal ? minVal : minVal + (maxVal - minVal) / 2;
			const trimmed = raw.trim();
			const n = trimmed ? Number(trimmed) : Number.NaN;
			if (!Number.isFinite(n)) return String(defVal);
			if (n < minVal) return String(minVal);
			if (n > maxVal) return String(maxVal);
			return String(n);
		}
		return raw;
	}

	get value(): string {
		const t = this.type;
		if (this._dirtyValue) {
			return this._sanitizeInputValue(this._value);
		}
		const attr = this.getAttribute('value');
		if (attr !== null) {
			return this._sanitizeInputValue(attr);
		}
		if (t === 'checkbox' || t === 'radio') return 'on';
		if (t === 'color' || t === 'range') {
			return this._sanitizeInputValue('');
		}
		return '';
	}

	set value(val: string) {
		const raw = val === null ? '' : String(val);
		if (this.type === 'file') {
			if (raw !== '') {
				throw new DOMException(
					'Failed to set the value property on HTMLInputElement: This input element accepts a filename, which may only be programmatically set to the empty string.',
					'InvalidStateError',
				);
			}
			this._dirtyValue = true;
			this._value = '';
			const doc = this._ownerDocument;
			if (doc && !doc._suppressHostValueSync && this.nodeId > 0) {
				doc._onValueChange?.(this.nodeId, '');
			}
			return;
		}
		const next = this._sanitizeInputValue(raw);
		this._dirtyValue = true;
		this._value = next;
		const len = next.length;
		if (this._selectionStart > len) this._selectionStart = len;
		if (this._selectionEnd > len) this._selectionEnd = len;
		const doc = this._ownerDocument;
		if (doc && !doc._suppressHostValueSync && this.nodeId > 0) {
			doc._onValueChange?.(this.nodeId, next);
		}
	}

	get valueAsNumber(): number {
		const t = this.type;
		if (t === 'date') {
			const raw = this.value;
			if (!raw) return Number.NaN;
			return parseDateInputValue(raw);
		}
		if (t !== 'number' && t !== 'range') return Number.NaN;
		const raw = this.value.trim();
		if (!raw) return Number.NaN;
		return Number(raw);
	}

	set valueAsNumber(val: number) {
		const t = this.type;
		if (t === 'date') {
			const n = Number(val);
			if (!Number.isFinite(n)) {
				this.value = '';
			} else {
				const d = new Date(n);
				this.value = Number.isNaN(d.getTime()) ? '' : formatDateInputValue(d);
			}
			return;
		}
		if (t !== 'number' && t !== 'range') {
			throw new DOMException(
				"Failed to set the 'valueAsNumber' property on 'HTMLInputElement': This input element does not support Number values.",
				'InvalidStateError',
			);
		}
		const n = Number(val);
		if (!Number.isFinite(n)) {
			this.value = '';
		} else {
			this.value = String(n);
		}
	}

	get valueAsDate(): Date | null {
		if (this.type !== 'date') return null;
		const ms = this.valueAsNumber;
		return Number.isNaN(ms) ? null : new Date(ms);
	}

	set valueAsDate(val: Date | null) {
		if (this.type !== 'date') {
			throw new DOMException(
				"Failed to set the 'valueAsDate' property on 'HTMLInputElement': This input element does not support Date values.",
				'InvalidStateError',
			);
		}
		if (val === null) {
			this.value = '';
			return;
		}
		if (!(val instanceof Date)) {
			throw new TypeError(
				"Failed to set the 'valueAsDate' property on 'HTMLInputElement': parameter 1 is not of type 'object'.",
			);
		}
		const ms = val.getTime();
		this.value = Number.isNaN(ms) ? '' : formatDateInputValue(val);
	}

	private _stepBy(
		direction: 1 | -1,
		method: 'stepUp' | 'stepDown',
		n: number,
	): void {
		const t = this.type;
		if (t !== 'number' && t !== 'range') {
			throw new DOMException(
				`Failed to execute '${method}' on 'HTMLInputElement': This input element does not support stepping.`,
				'InvalidStateError',
			);
		}
		const stepRaw = this.step;
		let sLo = 0;
		let sHi = stepRaw.length;
		while (sLo < sHi && stepRaw.charCodeAt(sLo) <= 32) sLo++;
		while (sHi > sLo && stepRaw.charCodeAt(sHi - 1) <= 32) sHi--;
		if (
			sHi - sLo === 3 &&
			(stepRaw.charCodeAt(sLo) | 32) === 97 &&
			(stepRaw.charCodeAt(sLo + 1) | 32) === 110 &&
			(stepRaw.charCodeAt(sLo + 2) | 32) === 121
		) {
			throw new DOMException(
				`Failed to execute '${method}' on 'HTMLInputElement': This form element does not have an allowed value step.`,
				'InvalidStateError',
			);
		}
		const parsedStep = sLo < sHi ? Number(stepRaw) : Number.NaN;
		const step = Number.isFinite(parsedStep) && parsedStep > 0 ? parsedStep : 1;
		const count = Math.trunc(Number(n)) || 0;
		const minRaw = this.min;
		let minHasNonWs = false;
		for (let k = 0; k < minRaw.length; k++) {
			const c = minRaw.charCodeAt(k);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
				continue;
			}
			minHasNonWs = c >= 128 ? minRaw.trim().length > 0 : true;
			break;
		}
		const maxRaw = this.max;
		let maxHasNonWs = false;
		for (let k = 0; k < maxRaw.length; k++) {
			const c = maxRaw.charCodeAt(k);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
				continue;
			}
			maxHasNonWs = c >= 128 ? maxRaw.trim().length > 0 : true;
			break;
		}
		const minVal = minHasNonWs ? Number(minRaw) : Number.NaN;
		const maxVal = maxHasNonWs ? Number(maxRaw) : Number.NaN;
		const hasMin = Number.isFinite(minVal);
		const hasMax = Number.isFinite(maxVal);
		if (hasMin && hasMax && minVal > maxVal) return;

		const stepBase = hasMin ? minVal : 0;
		const raw = this.value.trim();
		const parsed = raw !== '' ? Number(raw) : Number.NaN;
		let value = Number.isFinite(parsed) ? parsed : 0;
		const delta = direction * step * count;

		if (delta > 0 && hasMax && value > maxVal) return;
		if (delta < 0 && hasMin && value < minVal) return;

		const eps = 1e-9;
		const rawDiff = value - stepBase;
		const k = rawDiff / step;
		const rem = Math.abs(rawDiff - Math.round(k) * step);
		if (delta !== 0 && rem > eps) {
			value =
				delta > 0
					? stepBase + Math.ceil(k) * step
					: stepBase + Math.floor(k) * step;
		} else {
			value += delta;
		}

		if (hasMin && value < minVal) {
			value = minVal;
		}
		if (hasMax && value > maxVal) {
			const maxSteps = Math.floor((maxVal - stepBase + eps) / step);
			value = stepBase + maxSteps * step;
			if (hasMin && value < minVal) {
				value = minVal;
			}
		}

		const normalized = Number.isInteger(step)
			? value
			: Number(value.toPrecision(12));
		this.value = String(normalized === 0 ? 0 : normalized);
	}

	stepUp(n = 1): void {
		this._stepBy(1, 'stepUp', n);
	}

	stepDown(n = 1): void {
		this._stepBy(-1, 'stepDown', n);
	}

	get defaultChecked(): boolean {
		return this.hasAttribute('checked');
	}

	set defaultChecked(value: boolean) {
		setBooleanAttribute(this, 'checked', Boolean(value));
	}

	get checked(): boolean {
		return this._dirtyChecked ? this._checked : this.defaultChecked;
	}

	set checked(value: boolean) {
		const next = Boolean(value);
		this._dirtyChecked = true;
		this._checked = next;
		if (next && this.type === 'radio' && this.name) {
			this.uncheckSiblingRadios();
		}
	}

	private getRadioGroup(): VirtualHTMLInputElement[] {
		if (!this.name) return [this];
		const ownerForm = this.form;
		const scopeRoot = ownerForm ?? getTreeRoot(this);
		const targetName = this.name;
		const radios: VirtualHTMLInputElement[] = [];
		visitElements(scopeRoot, (el) => {
			if (
				el instanceof VirtualHTMLInputElement &&
				el.type === 'radio' &&
				el.name === targetName &&
				el.form === ownerForm
			) {
				radios.push(el);
			}
		});
		if (!radios.includes(this)) radios.push(this);
		return radios;
	}

	private uncheckSiblingRadios(): void {
		const targetName = this.name;
		if (!targetName) return;
		const ownerForm = this.form;
		const scopeRoot = ownerForm ?? getTreeRoot(this);
		visitElements(scopeRoot, (el) => {
			if (
				el !== this &&
				el instanceof VirtualHTMLInputElement &&
				el.type === 'radio' &&
				el.name === targetName &&
				el.form === ownerForm
			) {
				el._dirtyChecked = true;
				el._checked = false;
			}
		});
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
	}

	get readOnly(): boolean {
		return this.hasAttribute('readonly');
	}

	set readOnly(value: boolean) {
		setBooleanAttribute(this, 'readonly', Boolean(value));
	}

	get required(): boolean {
		return this.hasAttribute('required');
	}

	set required(value: boolean) {
		setBooleanAttribute(this, 'required', Boolean(value));
	}

	get placeholder(): string {
		return this.getAttribute('placeholder') ?? '';
	}

	set placeholder(value: string) {
		this.setAttribute('placeholder', String(value));
	}

	get min(): string {
		return this.getAttribute('min') ?? '';
	}

	set min(value: string) {
		this.setAttribute('min', String(value));
	}

	get max(): string {
		return this.getAttribute('max') ?? '';
	}

	set max(value: string) {
		this.setAttribute('max', String(value));
	}

	get step(): string {
		return this.getAttribute('step') ?? '';
	}

	set step(value: string) {
		this.setAttribute('step', String(value));
	}

	get maxLength(): number {
		return parseNonNegativeInt(this.getAttribute('maxlength'), -1);
	}

	set maxLength(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		if (n < 0) {
			throw new DOMException(
				'maxLength must be non-negative',
				'IndexSizeError',
			);
		}
		this.setAttribute('maxlength', String(n));
	}

	get minLength(): number {
		return parseNonNegativeInt(this.getAttribute('minlength'), -1);
	}

	set minLength(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		if (n < 0) {
			throw new DOMException(
				'minLength must be non-negative',
				'IndexSizeError',
			);
		}
		this.setAttribute('minlength', String(n));
	}

	get pattern(): string {
		return this.getAttribute('pattern') ?? '';
	}

	set pattern(value: string) {
		this.setAttribute('pattern', String(value));
	}

	get multiple(): boolean {
		return this.hasAttribute('multiple');
	}

	set multiple(value: boolean) {
		setBooleanAttribute(this, 'multiple', Boolean(value));
	}

	get accept(): string {
		return this.getAttribute('accept') ?? '';
	}

	set accept(value: string) {
		this.setAttribute('accept', String(value));
	}

	get alt(): string {
		return this.getAttribute('alt') ?? '';
	}

	set alt(value: string) {
		this.setAttribute('alt', String(value));
	}

	get autocomplete(): string {
		return this.getAttribute('autocomplete') ?? '';
	}

	set autocomplete(value: string) {
		this.setAttribute('autocomplete', String(value));
	}

	get src(): string {
		const raw = this.getAttribute('src');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set src(value: string) {
		this.setAttribute('src', String(value));
	}

	get size(): number {
		return parsePositiveInt(this.getAttribute('size'), 20);
	}

	set size(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		if (n <= 0) {
			throw new DOMException('size must be positive', 'IndexSizeError');
		}
		this.setAttribute('size', String(n));
	}

	get formAction(): string {
		const raw = this.getAttribute('formaction');
		if (raw === null) return this.ownerDocument?.url ?? '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set formAction(value: string) {
		this.setAttribute('formaction', String(value));
	}

	get formMethod(): string {
		const attr = this.getAttribute('formmethod');
		if (!attr) return '';
		switch (attr.length) {
			case 3:
				if (
					attr === 'get' ||
					((attr.charCodeAt(0) | 32) === 103 && attr.toLowerCase() === 'get')
				) {
					return 'get';
				}
				return '';
			case 4:
				if (
					attr === 'post' ||
					((attr.charCodeAt(0) | 32) === 112 && attr.toLowerCase() === 'post')
				) {
					return 'post';
				}
				return '';
			case 6:
				if (
					attr === 'dialog' ||
					((attr.charCodeAt(0) | 32) === 100 && attr.toLowerCase() === 'dialog')
				) {
					return 'dialog';
				}
				return '';
			default:
				return '';
		}
	}

	set formMethod(value: string) {
		this.setAttribute('formmethod', String(value));
	}

	get formNoValidate(): boolean {
		return this.hasAttribute('formnovalidate');
	}

	set formNoValidate(value: boolean) {
		setBooleanAttribute(this, 'formnovalidate', Boolean(value));
	}

	get formTarget(): string {
		return this.getAttribute('formtarget') ?? '';
	}

	set formTarget(value: string) {
		this.setAttribute('formtarget', String(value));
	}

	get files(): VirtualFileList | null {
		if (this.type !== 'file') return null;
		if (!this._files) this._files = new VirtualFileList();
		return this._files;
	}

	set files(list: VirtualFileList | null) {
		if (this.type === 'file' && list) {
			this._files = list;
		}
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	get willValidate(): boolean {
		if (isFormControlDisabled(this) || this.readOnly || isInsideDatalist(this))
			return false;
		const t = this.type;
		return t !== 'hidden' && t !== 'reset' && t !== 'button' && t !== 'image';
	}

	private computeValidity(): ValidityFlags {
		const flags = emptyValidityFlags();
		if (!this.willValidate) return flags;

		if ((this._customValidity ?? '').length > 0) {
			flags.customError = true;
		}

		const t = this.type;
		const val = this.value;

		if (this.required) {
			if (t === 'checkbox') {
				if (!this.checked) flags.valueMissing = true;
			} else if (t === 'radio') {
				if (!this.getRadioGroup().some((r) => r.checked)) {
					flags.valueMissing = true;
				}
			} else if (t === 'file') {
				if ((this._files?.length ?? 0) === 0) flags.valueMissing = true;
			} else if (val.length === 0) {
				flags.valueMissing = true;
			}
		}

		if (t === 'email' && val.length > 0) {
			if (!this.multiple) {
				if (!SIMPLE_EMAIL_RE.test(val)) flags.typeMismatch = true;
			} else {
				let pos = 0;
				const len = val.length;
				while (pos <= len) {
					let comma = val.indexOf(',', pos);
					if (comma === -1) comma = len;
					if (!SIMPLE_EMAIL_RE.test(val.slice(pos, comma).trim())) {
						flags.typeMismatch = true;
						break;
					}
					pos = comma + 1;
				}
			}
		}

		if (t === 'url' && val.length > 0) {
			if (val.indexOf(':') === -1) {
				flags.typeMismatch = true;
			} else {
				try {
					new URL(val);
				} catch {
					flags.typeMismatch = true;
				}
			}
		}

		if (isTextConstraintType(t)) {
			if (this.pattern && val.length > 0) {
				const re = getCompiledInputPattern(this.pattern);
				if (re !== null && !re.test(val)) flags.patternMismatch = true;
			}

			const minLen = this.minLength;
			if (minLen >= 0 && val.length > 0 && val.length < minLen) {
				flags.tooShort = true;
			}

			const maxLen = this.maxLength;
			if (maxLen >= 0 && val.length > maxLen) {
				flags.tooLong = true;
			}
		}

		if (t === 'number' || t === 'range') {
			if (val.length > 0) {
				const num = Number(val);
				if (!Number.isFinite(num)) {
					flags.badInput = true;
				} else {
					const minVal = this.min !== '' ? Number(this.min) : Number.NaN;
					const maxVal = this.max !== '' ? Number(this.max) : Number.NaN;
					if (Number.isFinite(minVal) && num < minVal) {
						flags.rangeUnderflow = true;
					}
					if (Number.isFinite(maxVal) && num > maxVal) {
						flags.rangeOverflow = true;
					}
					const stepRaw = this.step;
					let sLo = 0;
					let sHi = stepRaw.length;
					while (sLo < sHi && stepRaw.charCodeAt(sLo) <= 32) sLo++;
					while (sHi > sLo && stepRaw.charCodeAt(sHi - 1) <= 32) sHi--;
					const isAnyStep =
						sHi - sLo === 3 &&
						(stepRaw.charCodeAt(sLo) | 32) === 97 &&
						(stepRaw.charCodeAt(sLo + 1) | 32) === 110 &&
						(stepRaw.charCodeAt(sLo + 2) | 32) === 121;
					if (!isAnyStep) {
						const parsedStep = sLo < sHi ? Number(stepRaw) : Number.NaN;
						const stepNum =
							Number.isFinite(parsedStep) && parsedStep > 0 ? parsedStep : 1;
						const base = Number.isFinite(minVal) ? minVal : 0;
						const rem = Math.abs((num - base) % stepNum);
						const eps = 1e-9;
						if (rem > eps && Math.abs(rem - stepNum) > eps) {
							flags.stepMismatch = true;
						}
					}
				}
			}
		} else if (
			val.length > 0 &&
			(t === 'date' ||
				t === 'time' ||
				t === 'month' ||
				t === 'week' ||
				t === 'datetime-local')
		) {
			const cur = parseTemporalComparable(t, val);
			if (cur !== null) {
				const minRaw = this.min;
				if (minRaw !== '') {
					const minVal = parseTemporalComparable(t, minRaw);
					if (minVal !== null && cur < minVal) flags.rangeUnderflow = true;
				}
				const maxRaw = this.max;
				if (maxRaw !== '') {
					const maxVal = parseTemporalComparable(t, maxRaw);
					if (maxVal !== null && cur > maxVal) flags.rangeOverflow = true;
				}
			}
		}

		return flags;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => this.computeValidity());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return formatValidationMessage(
			this.computeValidity(),
			this._customValidity ?? '',
		);
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	checkValidity(): boolean {
		if (this.validity.valid) return true;
		this.dispatchEvent(
			new VirtualEvent('invalid', { bubbles: false, cancelable: true }),
		);
		return false;
	}

	reportValidity(): boolean {
		return this.checkValidity();
	}

	get selectionStart(): number | null {
		if (!isSelectionInputType(this.type)) return null;
		return this._selectionStart ?? 0;
	}

	set selectionStart(pos: number | null) {
		assertSelectionInputType(this);
		const raw = Math.trunc(pos ?? 0);
		const n = Number.isFinite(raw)
			? Math.max(0, Math.min(this.value.length, raw))
			: 0;
		this._selectionStart = n;
		if ((this._selectionEnd ?? 0) < n) this._selectionEnd = n;
	}

	get selectionEnd(): number | null {
		if (!isSelectionInputType(this.type)) return null;
		return this._selectionEnd ?? 0;
	}

	set selectionEnd(pos: number | null) {
		assertSelectionInputType(this);
		const raw = Math.trunc(pos ?? 0);
		const n = Number.isFinite(raw)
			? Math.max(0, Math.min(this.value.length, raw))
			: 0;
		this._selectionEnd = n;
		if ((this._selectionStart ?? 0) > n) this._selectionStart = n;
	}

	get selectionDirection(): 'forward' | 'backward' | 'none' | null {
		if (!isSelectionInputType(this.type)) return null;
		return this._selectionDirection ?? 'none';
	}

	set selectionDirection(dir: 'forward' | 'backward' | 'none' | null) {
		assertSelectionInputType(this);
		if (dir === 'forward' || dir === 'backward' || dir === 'none') {
			this._selectionDirection = dir;
		}
	}

	select(): void {
		this._selectionStart = 0;
		this._selectionEnd = this.value.length;
		this._selectionDirection = 'none';
		this.dispatchEvent(
			new VirtualEvent('select', { bubbles: true, cancelable: false }),
		);
	}

	setSelectionRange(
		start: number | null,
		end: number | null,
		direction: 'forward' | 'backward' | 'none' = 'none',
	): void {
		assertSelectionInputType(this);
		const len = this.value.length;
		const rawS = Math.trunc(start ?? 0);
		const rawE = end === null || end === undefined ? len : Math.trunc(end);
		const e = Number.isFinite(rawE) ? Math.max(0, Math.min(len, rawE)) : 0;
		const s = Number.isFinite(rawS) ? Math.max(0, Math.min(e, rawS)) : 0;
		this._selectionStart = s;
		this._selectionEnd = e;
		this._selectionDirection =
			direction === 'forward' || direction === 'backward' ? direction : 'none';
	}

	setRangeText(
		replacement: string,
		start?: number,
		end?: number,
		selectionMode: 'select' | 'start' | 'end' | 'preserve' = 'preserve',
	): void {
		if (
			selectionMode !== 'select' &&
			selectionMode !== 'start' &&
			selectionMode !== 'end' &&
			selectionMode !== 'preserve'
		) {
			throw new TypeError(
				`Failed to execute 'setRangeText': The provided value '${String(selectionMode)}' is not a valid enum value of type SelectionMode.`,
			);
		}
		const rep = String(replacement);
		const val = this.value;
		const len = val.length;
		let s: number;
		let e: number;
		if (start === undefined && end === undefined) {
			s = this.selectionStart ?? 0;
			e = this.selectionEnd ?? 0;
		} else {
			const rawS = Number(start ?? 0);
			const rawE = Number(end ?? len);
			if (rawS > rawE) {
				throw new DOMException(
					'The index provided is greater than the end index.',
					'IndexSizeError',
				);
			}
			s = Math.max(
				0,
				Math.min(len, Number.isFinite(rawS) ? Math.trunc(rawS) : 0),
			);
			e = Math.max(
				0,
				Math.min(len, Number.isFinite(rawE) ? Math.trunc(rawE) : len),
			);
		}

		let newSelStart = this.selectionStart ?? 0;
		let newSelEnd = this.selectionEnd ?? 0;
		const next = val.slice(0, s) + rep + val.slice(e);
		const repLen = rep.length;
		const delta = repLen - (e - s);

		if (selectionMode === 'select') {
			newSelStart = s;
			newSelEnd = s + repLen;
		} else if (selectionMode === 'start') {
			newSelStart = s;
			newSelEnd = s;
		} else if (selectionMode === 'end') {
			newSelStart = s + repLen;
			newSelEnd = newSelStart;
		} else {
			const repEnd = s + repLen;
			if (newSelStart > e) {
				newSelStart += delta;
			} else if (newSelStart > s) {
				newSelStart = s;
			}
			if (newSelEnd > e) {
				newSelEnd += delta;
			} else if (newSelEnd > s) {
				newSelEnd = repEnd;
			}
		}

		this.value = next;
		const nextLen = next.length;
		this._selectionStart = Math.max(0, Math.min(nextLen, newSelStart));
		this._selectionEnd = Math.max(
			this._selectionStart,
			Math.min(nextLen, newSelEnd),
		);
	}

	override click(): void {
		if (isFormControlDisabled(this) || this.inert) return;
		const t = this.type;
		const prevChecked = this.checked;
		const prevDirty = this._dirtyChecked;
		const prevIndeterminate = this.indeterminate;
		let prevCheckedRadio: VirtualHTMLInputElement | null = null;
		let prevCheckedRadioDirty = false;

		if (t === 'checkbox') {
			this.checked = !prevChecked;
			this.indeterminate = false;
		} else if (t === 'radio') {
			const targetName = this.name;
			if (targetName) {
				const ownerForm = this.form;
				const scopeRoot = ownerForm ?? getTreeRoot(this);
				visitElements(scopeRoot, (el) => {
					if (
						prevCheckedRadio === null &&
						el !== this &&
						el instanceof VirtualHTMLInputElement &&
						el.type === 'radio' &&
						el.name === targetName &&
						el.form === ownerForm &&
						el.checked
					) {
						prevCheckedRadio = el;
						prevCheckedRadioDirty = el._dirtyChecked;
					}
				});
			}
			this.checked = true;
		}

		const ev = new VirtualMouseEvent('click', {
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		const notCanceled = this.dispatchEvent(ev);

		if (!notCanceled) {
			if (t === 'checkbox') {
				this._dirtyChecked = prevDirty;
				this._checked = prevChecked;
				this.indeterminate = prevIndeterminate;
			} else if (t === 'radio') {
				this._dirtyChecked = prevDirty;
				this._checked = prevChecked;
				if (prevCheckedRadio !== null) {
					const restoreRadio = prevCheckedRadio as VirtualHTMLInputElement;
					restoreRadio._dirtyChecked = prevCheckedRadioDirty;
					restoreRadio._checked = true;
				}
			}
			return;
		}

		if (t === 'submit') {
			this.form?.requestSubmit(this);
		} else if (t === 'reset') {
			this.form?.reset();
		}
	}

	private _popoverTargetElement: VirtualElement | null | undefined = undefined;

	get popoverTargetElement(): VirtualElement | null {
		if (this._popoverTargetElement !== undefined) {
			return this._popoverTargetElement;
		}
		const id = this.getAttribute('popovertarget');
		if (!id) return null;
		const root = this.getRootNode();
		if (root instanceof VirtualDocument || root instanceof VirtualShadowRoot) {
			return root.getElementById(id);
		}
		return this.ownerDocument?.getElementById(id) ?? null;
	}

	set popoverTargetElement(value: VirtualElement | null) {
		this._popoverTargetElement = value instanceof VirtualElement ? value : null;
	}

	get popoverTargetAction(): string {
		const raw = (this.getAttribute('popovertargetaction') ?? '')
			.trim()
			.toLowerCase();
		if (raw === 'show' || raw === 'hide' || raw === 'toggle') return raw;
		return 'toggle';
	}

	set popoverTargetAction(value: string) {
		this.setAttribute('popovertargetaction', String(value));
	}

	/** @internal */
	override _onDefaultEventAction(event: VirtualEvent): void {
		if (
			event.type === 'keydown' &&
			!event.isTrusted &&
			(event as { key?: string }).key === 'Enter' &&
			!(event as { shiftKey?: boolean }).shiftKey &&
			!isFormControlDisabled(this) &&
			!this.inert
		) {
			const t = this.type;
			if (
				t !== 'button' &&
				t !== 'submit' &&
				t !== 'reset' &&
				t !== 'image' &&
				t !== 'checkbox' &&
				t !== 'radio' &&
				t !== 'file' &&
				t !== 'hidden' &&
				t !== 'color' &&
				t !== 'range'
			) {
				const ownerForm = this.form;
				if (ownerForm) {
					let submitter: VirtualHTMLElement | null = null;
					for (const ctrl of ownerForm.elements) {
						if (isFormControlDisabled(ctrl)) continue;
						if (ctrl.localName === 'button') {
							if (isButtonSubmitType(ctrl)) {
								submitter = ctrl as VirtualHTMLElement;
								break;
							}
						} else if (ctrl.localName === 'input') {
							const rawIt = ctrl.getAttribute('type');
							if (
								rawIt !== null &&
								((rawIt.length === 6 &&
									(rawIt === 'submit' || rawIt.toLowerCase() === 'submit')) ||
									(rawIt.length === 5 &&
										(rawIt === 'image' || rawIt.toLowerCase() === 'image')))
							) {
								submitter = ctrl as VirtualHTMLElement;
								break;
							}
						}
					}
					ownerForm._requestSubmit(submitter, Boolean(event.isTrusted));
					return;
				}
			}
		}
		super._onDefaultEventAction(event);
	}

	/** @internal */
	_reset(): void {
		this._dirtyValue = false;
		this._value = '';
		this._dirtyChecked = false;
		this._checked = false;
		const len = this.value.length;
		if (this._selectionStart > len) this._selectionStart = len;
		if (this._selectionEnd > len) this._selectionEnd = len;
		this._selectionDirection = 'none';
	}

	override cloneNode(deep = false): VirtualElement {
		const clone = super.cloneNode(deep) as VirtualHTMLInputElement;
		clone._dirtyValue = this._dirtyValue;
		clone._value = this._value;
		clone._dirtyChecked = this._dirtyChecked;
		clone._checked = this._checked;
		return clone;
	}
}

export class VirtualHTMLButtonElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLButtonElement';
	}
	private _customValidity = '';
	private _validity: VirtualValidityState | null = null;

	get type(): string {
		const attr = this.getAttribute('type');
		if (!attr) return 'submit';
		if (attr === 'reset' || attr === 'button' || attr === 'submit') return attr;
		const len = attr.length;
		if (len !== 5 && len !== 6) return 'submit';
		const raw = attr.toLowerCase();
		if (raw === 'reset' || raw === 'button' || raw === 'submit') return raw;
		return 'submit';
	}

	set type(value: string) {
		this.setAttribute('type', String(value));
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get value(): string {
		return this.getAttribute('value') ?? '';
	}

	set value(value: string) {
		this.setAttribute('value', String(value));
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	get formAction(): string {
		const raw = this.getAttribute('formaction');
		if (raw === null) return this.ownerDocument?.url ?? '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set formAction(value: string) {
		this.setAttribute('formaction', String(value));
	}

	get formEnctype(): string {
		const attr = this.getAttribute('formenctype');
		if (!attr) return '';
		const len = attr.length;
		if (len !== 10 && len !== 19 && len !== 33) return '';
		if (
			attr === 'application/x-www-form-urlencoded' ||
			attr === 'multipart/form-data' ||
			attr === 'text/plain'
		) {
			return attr;
		}
		const raw = attr.toLowerCase();
		if (
			raw === 'application/x-www-form-urlencoded' ||
			raw === 'multipart/form-data' ||
			raw === 'text/plain'
		) {
			return raw;
		}
		return '';
	}

	set formEnctype(value: string) {
		this.setAttribute('formenctype', String(value));
	}

	get formMethod(): string {
		const attr = this.getAttribute('formmethod');
		if (!attr) return '';
		const len = attr.length;
		if (len !== 3 && len !== 4 && len !== 6) return '';
		if (attr === 'get' || attr === 'post' || attr === 'dialog') return attr;
		const raw = attr.toLowerCase();
		if (raw === 'get' || raw === 'post' || raw === 'dialog') return raw;
		return '';
	}

	set formMethod(value: string) {
		this.setAttribute('formmethod', String(value));
	}

	get formNoValidate(): boolean {
		return this.hasAttribute('formnovalidate');
	}

	set formNoValidate(value: boolean) {
		setBooleanAttribute(this, 'formnovalidate', Boolean(value));
	}

	get formTarget(): string {
		return this.getAttribute('formtarget') ?? '';
	}

	set formTarget(value: string) {
		this.setAttribute('formtarget', String(value));
	}

	get willValidate(): boolean {
		return (
			!isFormControlDisabled(this) &&
			this.type === 'submit' &&
			!isInsideDatalist(this)
		);
	}

	private computeValidity(): ValidityFlags {
		const flags = emptyValidityFlags();
		if (!this.willValidate) return flags;
		if ((this._customValidity ?? '').length > 0) flags.customError = true;
		return flags;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => this.computeValidity());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return formatValidationMessage(
			this.computeValidity(),
			this._customValidity ?? '',
		);
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	checkValidity(): boolean {
		if (this.validity.valid) return true;
		this.dispatchEvent(
			new VirtualEvent('invalid', { bubbles: false, cancelable: true }),
		);
		return false;
	}

	reportValidity(): boolean {
		return this.checkValidity();
	}

	private _popoverTargetElement: VirtualElement | null | undefined = undefined;

	get popoverTargetElement(): VirtualElement | null {
		if (this._popoverTargetElement !== undefined) {
			return this._popoverTargetElement;
		}
		const id = this.getAttribute('popovertarget');
		if (!id) return null;
		const root = this.getRootNode();
		if (root instanceof VirtualDocument || root instanceof VirtualShadowRoot) {
			return root.getElementById(id);
		}
		return this.ownerDocument?.getElementById(id) ?? null;
	}

	set popoverTargetElement(value: VirtualElement | null) {
		this._popoverTargetElement = value instanceof VirtualElement ? value : null;
	}

	get popoverTargetAction(): string {
		const raw = (this.getAttribute('popovertargetaction') ?? '')
			.trim()
			.toLowerCase();
		if (raw === 'show' || raw === 'hide' || raw === 'toggle') return raw;
		return 'toggle';
	}

	set popoverTargetAction(value: string) {
		this.setAttribute('popovertargetaction', String(value));
	}

	override click(): void {
		if (isFormControlDisabled(this) || this.inert) return;
		const ev = new VirtualMouseEvent('click', {
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		if (!this.dispatchEvent(ev)) return;
		if (this.type === 'submit') {
			this.form?.requestSubmit(this);
		} else if (this.type === 'reset') {
			this.form?.reset();
		}
	}
}

function isFormListedTag(tag: string): boolean {
	return (
		tag === 'button' ||
		tag === 'fieldset' ||
		tag === 'input' ||
		tag === 'object' ||
		tag === 'output' ||
		tag === 'select' ||
		tag === 'textarea'
	);
}

type ValidatableControl =
	| VirtualHTMLInputElement
	| VirtualHTMLButtonElement
	| VirtualHTMLSelectElement
	| VirtualHTMLTextAreaElement;

function isValidatableControl(el: VirtualElement): el is ValidatableControl {
	const candidate = el as {
		checkValidity?: unknown;
		reportValidity?: unknown;
	};
	return (
		typeof candidate.checkValidity === 'function' &&
		typeof candidate.reportValidity === 'function' &&
		(el instanceof VirtualHTMLInputElement ||
			el instanceof VirtualHTMLButtonElement ||
			el instanceof VirtualHTMLSelectElement ||
			el instanceof VirtualHTMLTextAreaElement ||
			el.localName === 'input' ||
			el.localName === 'button' ||
			el.localName === 'select' ||
			el.localName === 'textarea')
	);
}

export class VirtualHTMLFormElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLFormElement';
	}
	private _relList: VirtualAttributeTokenList | null = null;
	private _submitCount = 0;

	get action(): string {
		const raw = this.getAttribute('action');
		if (raw === null) return this.ownerDocument?.url ?? '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set action(value: string) {
		this.setAttribute('action', String(value));
	}

	get method(): string {
		const attr = this.getAttribute('method');
		if (!attr) return 'get';
		const len = attr.length;
		if (len !== 3 && len !== 4 && len !== 6) return 'get';
		if (attr === 'post' || attr === 'dialog' || attr === 'get') return attr;
		const raw = attr.toLowerCase();
		if (raw === 'post' || raw === 'dialog' || raw === 'get') return raw;
		return 'get';
	}

	set method(value: string) {
		this.setAttribute('method', String(value));
	}

	get enctype(): string {
		const attr = this.getAttribute('enctype');
		if (!attr) return 'application/x-www-form-urlencoded';
		switch (attr.length) {
			case 19:
				if (
					attr === 'multipart/form-data' ||
					((attr.charCodeAt(0) | 32) === 109 &&
						attr.toLowerCase() === 'multipart/form-data')
				) {
					return 'multipart/form-data';
				}
				return 'application/x-www-form-urlencoded';
			case 10:
				if (
					attr === 'text/plain' ||
					((attr.charCodeAt(0) | 32) === 116 &&
						attr.toLowerCase() === 'text/plain')
				) {
					return 'text/plain';
				}
				return 'application/x-www-form-urlencoded';
			default:
				return 'application/x-www-form-urlencoded';
		}
	}

	set enctype(value: string) {
		this.setAttribute('enctype', String(value));
	}

	get encoding(): string {
		return this.enctype;
	}

	set encoding(value: string) {
		this.enctype = value;
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get target(): string {
		return this.getAttribute('target') ?? '';
	}

	set target(value: string) {
		this.setAttribute('target', String(value));
	}

	get noValidate(): boolean {
		return this.hasAttribute('novalidate');
	}

	set noValidate(value: boolean) {
		setBooleanAttribute(this, 'novalidate', Boolean(value));
	}

	get autocomplete(): string {
		const attr = this.getAttribute('autocomplete');
		if (!attr || attr.length !== 3) return 'on';
		if (attr === 'off') return 'off';
		return attr.toLowerCase() === 'off' ? 'off' : 'on';
	}

	set autocomplete(value: string) {
		this.setAttribute('autocomplete', String(value));
	}

	get acceptCharset(): string {
		return this.getAttribute('accept-charset') ?? '';
	}

	set acceptCharset(value: string) {
		this.setAttribute('accept-charset', String(value));
	}

	get rel(): string {
		return this.getAttribute('rel') ?? '';
	}

	set rel(value: string) {
		this.setAttribute('rel', String(value));
	}

	get relList(): VirtualAttributeTokenList {
		if (!this._relList) {
			this._relList = new VirtualAttributeTokenList(this, 'rel');
		}
		return this._relList;
	}

	private _cachedControls: VirtualElement[] | null = null;
	private _cachedControlsVer = -1;

	private _collectFormControls(): VirtualElement[] {
		const doc = this._ownerDocument;
		if (this.isConnected && doc) {
			const ver = doc._layoutMutationVersion;
			if (this._cachedControls !== null && this._cachedControlsVer === ver) {
				return this._cachedControls;
			}
		}
		const root = getTreeRoot(this);
		const result: VirtualElement[] = [];
		const stack: VirtualNode[] = [root];
		while (stack.length > 0) {
			const node = stack.pop()!;
			if (node !== root && node instanceof VirtualElement) {
				const tag = node.localName;
				if (isFormListedTag(tag)) {
					const rawType = node.getAttribute('type');
					if (tag !== 'input' || rawType === null || !isAsciiImage(rawType)) {
						if (resolveFormOwner(node) === this) {
							result.push(node);
						}
					}
				}
			}
			const children = node._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i];
				if (child instanceof VirtualElement) {
					stack.push(child);
				}
			}
		}
		if (this.isConnected && doc) {
			this._cachedControls = result;
			this._cachedControlsVer = doc._layoutMutationVersion;
		} else {
			this._cachedControls = null;
			this._cachedControlsVer = -1;
		}
		return result;
	}

	override get elements(): VirtualHTMLFormControlsCollection {
		return new VirtualHTMLFormControlsCollection(() =>
			this._collectFormControls(),
		);
	}

	get length(): number {
		return this.elements.length;
	}

	/** @internal */
	get _submissionCount(): number {
		return this._submitCount ?? 0;
	}

	private _closeAncestorDialogForMethodDialog(
		submitter?: VirtualHTMLElement | null,
	): boolean {
		const raw =
			submitter?.getAttribute('formmethod') ||
			this.getAttribute('method') ||
			'';
		if (!raw || raw.length < 6) return false;
		if (raw !== 'dialog' && raw.trim().toLowerCase() !== 'dialog') return false;
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (cur.localName === 'dialog') {
				const retVal = submitter
					? (submitter.getAttribute('value') ??
						(submitter as unknown as { value?: string }).value)
					: undefined;
				const closeFn = (
					cur as unknown as { close?: (returnValue?: string) => void }
				).close;
				if (typeof closeFn === 'function') {
					closeFn.call(cur, retVal);
				} else {
					cur.removeAttribute('open');
				}
				return true;
			}
			cur = cur.parentElement;
		}
		return true;
	}

	submit(): void {
		this._submitCount = (this._submitCount ?? 0) + 1;
		if (this._closeAncestorDialogForMethodDialog(null)) return;
		const doc = this._ownerDocument ?? this.ownerDocument;
		if (doc) {
			docFormSubmitHooks.get(doc)?.(this, null);
		}
	}

	requestSubmit(submitter?: VirtualHTMLElement | null): void {
		this._requestSubmit(submitter, false);
	}

	/** @internal */
	_requestSubmit(submitter?: VirtualHTMLElement | null, trusted = false): void {
		let skipValidation = this.noValidate;
		if (submitter !== undefined && submitter !== null) {
			let isSubmitButton = false;
			const subLocal = submitter.localName;
			if (subLocal === 'button') {
				isSubmitButton = isButtonSubmitType(submitter);
			} else if (subLocal === 'input') {
				const rawType = submitter.getAttribute('type');
				if (rawType) {
					const tlen = rawType.length;
					if (tlen === 6) {
						isSubmitButton =
							rawType === 'submit' ||
							((rawType.charCodeAt(0) | 32) === 115 &&
								rawType.toLowerCase() === 'submit');
					} else if (tlen === 5) {
						isSubmitButton =
							rawType === 'image' ||
							((rawType.charCodeAt(0) | 32) === 105 &&
								rawType.toLowerCase() === 'image');
					}
				}
			}
			if (!isSubmitButton) {
				throw new TypeError('The specified element is not a submit button.');
			}
			if (resolveFormOwner(submitter) !== this) {
				throw new DOMException(
					'The specified element is not owned by this form element.',
					'NotFoundError',
				);
			}
			if (submitter.hasAttribute('formnovalidate')) {
				skipValidation = true;
			}
		}

		if (!skipValidation && !this.reportValidity()) {
			return;
		}

		const ev = new VirtualSubmitEvent('submit', {
			bubbles: true,
			cancelable: true,
			submitter: submitter ?? null,
		});
		if (trusted) {
			markVirtualEventTrusted(ev);
		}

		if (this.dispatchEvent(ev)) {
			if (this._closeAncestorDialogForMethodDialog(submitter ?? null)) {
				this._submitCount = (this._submitCount ?? 0) + 1;
				return;
			}
			const doc = this._ownerDocument ?? this.ownerDocument;
			const hook = doc ? docFormSubmitHooks.get(doc) : undefined;
			if (hook) {
				this._submitCount = (this._submitCount ?? 0) + 1;
				hook(this, submitter ?? null);
				return;
			}
			this.submit();
		}
	}

	reset(): void {
		const ev = new VirtualEvent('reset', {
			bubbles: true,
			cancelable: true,
		});
		if (!this.dispatchEvent(ev)) return;

		for (const el of this.elements) {
			const resettable = el as unknown as { _reset?: () => void };
			if (typeof resettable._reset === 'function') {
				resettable._reset();
			} else if (el.localName === 'select') {
				const raw = el as unknown as {
					_liveSelectedIndexExplicit?: boolean;
					options?: VirtualElement[];
				};
				raw._liveSelectedIndexExplicit = false;
				const opts = raw.options ?? [];
				for (const opt of opts) {
					const rawOpt = opt as unknown as {
						_liveSelectedDirty?: boolean;
						_liveSelected?: boolean;
						_invalidateStyleState?: () => void;
					};
					const prev = opt.selected;
					rawOpt._liveSelectedDirty = false;
					rawOpt._liveSelected = false;
					if (prev !== opt.selected) rawOpt._invalidateStyleState?.();
				}
			}
		}
	}

	checkValidity(): boolean {
		let allValid = true;
		for (const el of this.elements) {
			if (isValidatableControl(el) && !el.checkValidity()) {
				allValid = false;
			}
		}
		return allValid;
	}

	reportValidity(): boolean {
		let allValid = true;
		for (const el of this.elements) {
			if (isValidatableControl(el) && !el.reportValidity()) {
				allValid = false;
			}
		}
		return allValid;
	}
}

export class VirtualHTMLImageElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLImageElement';
	}
	private _naturalWidth = 0;
	private _naturalHeight = 0;

	get src(): string {
		const raw = this.getAttribute('src');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set src(value: string) {
		this.setAttribute('src', String(value));
	}

	get currentSrc(): string {
		return this.src;
	}

	get srcset(): string {
		return this.getAttribute('srcset') ?? '';
	}

	set srcset(value: string) {
		this.setAttribute('srcset', String(value));
	}

	get sizes(): string {
		return this.getAttribute('sizes') ?? '';
	}

	set sizes(value: string) {
		this.setAttribute('sizes', String(value));
	}

	get alt(): string {
		return this.getAttribute('alt') ?? '';
	}

	set alt(value: string) {
		this.setAttribute('alt', String(value));
	}

	get crossOrigin(): string | null {
		return normalizeCrossOrigin(this.getAttribute('crossorigin'));
	}

	set crossOrigin(value: string | null) {
		if (value === null) {
			this.removeAttribute('crossorigin');
		} else {
			this.setAttribute('crossorigin', String(value));
		}
	}

	get width(): number {
		return parseNonNegativeInt(this.getAttribute('width'), this._naturalWidth);
	}

	set width(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
		this.setAttribute('width', String(n));
	}

	get height(): number {
		return parseNonNegativeInt(
			this.getAttribute('height'),
			this._naturalHeight,
		);
	}

	set height(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
		this.setAttribute('height', String(n));
	}

	get naturalWidth(): number {
		return this._naturalWidth;
	}

	get naturalHeight(): number {
		return this._naturalHeight;
	}

	get complete(): boolean {
		const hasSource =
			(this.getAttribute('src') ?? '').length > 0 ||
			(this.getAttribute('srcset') ?? '').length > 0;
		if (!hasSource) return true;
		return this._naturalWidth > 0 && this._naturalHeight > 0;
	}

	get loading(): string {
		const attr = this.getAttribute('loading');
		if (!attr || attr.length !== 4) return 'eager';
		if (attr === 'lazy' || attr === 'eager') return attr;
		return attr.toLowerCase() === 'lazy' ? 'lazy' : 'eager';
	}

	set loading(value: string) {
		this.setAttribute('loading', String(value));
	}

	get decoding(): string {
		const attr = this.getAttribute('decoding');
		if (!attr) return 'auto';
		const len = attr.length;
		if (len !== 4 && len !== 5) return 'auto';
		if (attr === 'sync' || attr === 'async' || attr === 'auto') return attr;
		const raw = attr.toLowerCase();
		if (raw === 'sync' || raw === 'async' || raw === 'auto') return raw;
		return 'auto';
	}

	set decoding(value: string) {
		this.setAttribute('decoding', String(value));
	}

	get referrerPolicy(): string {
		return getReferrerPolicy(this.getAttribute('referrerpolicy'));
	}

	set referrerPolicy(value: string) {
		this.setAttribute('referrerpolicy', String(value));
	}

	get isMap(): boolean {
		return this.hasAttribute('ismap');
	}

	set isMap(value: boolean) {
		setBooleanAttribute(this, 'ismap', Boolean(value));
	}

	get useMap(): string {
		return this.getAttribute('usemap') ?? '';
	}

	set useMap(value: string) {
		this.setAttribute('usemap', String(value));
	}

	decode(): Promise<void> {
		return Promise.resolve();
	}
}

function isSupportedScriptType(type: string): boolean {
	return (
		type === 'classic' ||
		type === 'module' ||
		type === 'importmap' ||
		type === 'speculationrules'
	);
}

export class VirtualHTMLScriptElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLScriptElement';
	}
	private _forceAsync = true;

	static supports(type: string): boolean {
		return isSupportedScriptType(String(type));
	}

	get src(): string {
		const raw = this._getAttributeInternal('src');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set src(value: string) {
		this._setAttributeInternal('src', String(value));
	}

	get type(): string {
		return this._getAttributeInternal('type') ?? '';
	}

	set type(value: string) {
		this._setAttributeInternal('type', String(value));
	}

	get noModule(): boolean {
		return this._hasAttributeInternal('nomodule');
	}

	set noModule(value: boolean) {
		setBooleanAttribute(this, 'nomodule', Boolean(value));
	}

	get async(): boolean {
		return this._forceAsync || this._hasAttributeInternal('async');
	}

	set async(value: boolean) {
		this._forceAsync = false;
		setBooleanAttribute(this, 'async', Boolean(value));
	}

	get defer(): boolean {
		return this._hasAttributeInternal('defer');
	}

	set defer(value: boolean) {
		setBooleanAttribute(this, 'defer', Boolean(value));
	}

	get crossOrigin(): string | null {
		return normalizeCrossOrigin(this._getAttributeInternal('crossorigin'));
	}

	set crossOrigin(value: string | null) {
		if (value === null) {
			this._removeAttributeInternal('crossorigin');
		} else {
			this._setAttributeInternal('crossorigin', String(value));
		}
	}

	get text(): string {
		return this.textContent;
	}

	set text(value: string) {
		this.textContent = String(value);
	}

	get integrity(): string {
		return this._getAttributeInternal('integrity') ?? '';
	}

	set integrity(value: string) {
		this._setAttributeInternal('integrity', String(value));
	}

	get referrerPolicy(): string {
		return getReferrerPolicy(this._getAttributeInternal('referrerpolicy'));
	}

	set referrerPolicy(value: string) {
		this.setAttribute('referrerpolicy', String(value));
	}
}

export class VirtualHTMLLinkElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLLinkElement';
	}
	private _relList: VirtualAttributeTokenList | null = null;
	private _sheet: VirtualStyleSheet | null = null;

	get href(): string {
		const raw = this.getAttribute('href');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set href(value: string) {
		this.setAttribute('href', String(value));
	}

	get rel(): string {
		return this.getAttribute('rel') ?? '';
	}

	set rel(value: string) {
		this.setAttribute('rel', String(value));
	}

	get relList(): VirtualAttributeTokenList {
		if (!this._relList) {
			this._relList = new VirtualAttributeTokenList(this, 'rel');
		}
		return this._relList;
	}

	get as(): string {
		return this.getAttribute('as') ?? '';
	}

	set as(value: string) {
		this.setAttribute('as', String(value));
	}

	get media(): string {
		return this.getAttribute('media') ?? '';
	}

	set media(value: string) {
		this.setAttribute('media', String(value));
	}

	get type(): string {
		return this.getAttribute('type') ?? '';
	}

	set type(value: string) {
		this.setAttribute('type', String(value));
	}

	get crossOrigin(): string | null {
		return normalizeCrossOrigin(this.getAttribute('crossorigin'));
	}

	set crossOrigin(value: string | null) {
		if (value === null) {
			this.removeAttribute('crossorigin');
		} else {
			this.setAttribute('crossorigin', String(value));
		}
	}

	get integrity(): string {
		return this.getAttribute('integrity') ?? '';
	}

	set integrity(value: string) {
		this.setAttribute('integrity', String(value));
	}

	get referrerPolicy(): string {
		return getReferrerPolicy(this.getAttribute('referrerpolicy'));
	}

	set referrerPolicy(value: string) {
		this.setAttribute('referrerpolicy', String(value));
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
		if (this._sheet) {
			this._sheet.disabled = Boolean(value);
		}
	}

	get sheet(): VirtualStyleSheet | null {
		let isStylesheet = false;
		const rel = this.rel;
		if (rel === 'stylesheet') {
			isStylesheet = true;
		} else if (rel && rel.length >= 10) {
			const len = rel.length;
			let i = 0;
			while (i < len) {
				let c = rel.charCodeAt(i);
				if (c === 32 || (c >= 9 && c <= 13)) {
					i++;
					continue;
				}
				// Fall back to regex splitting so non-ASCII JS whitespace keeps exact parity.
				if (c > 127) {
					isStylesheet = rel
						.toLowerCase()
						.split(TOKEN_WS_SPLIT_RE)
						.includes('stylesheet');
					break;
				}
				const start = i++;
				while (i < len) {
					c = rel.charCodeAt(i);
					if (c === 32 || (c >= 9 && c <= 13)) break;
					if (c > 127) {
						isStylesheet = rel
							.toLowerCase()
							.split(TOKEN_WS_SPLIT_RE)
							.includes('stylesheet');
						i = len;
						break;
					}
					i++;
				}
				if (
					i - start === 10 &&
					(rel.charCodeAt(start) | 32) === 115 &&
					(rel.charCodeAt(start + 1) | 32) === 116 &&
					(rel.charCodeAt(start + 2) | 32) === 121 &&
					(rel.charCodeAt(start + 3) | 32) === 108 &&
					(rel.charCodeAt(start + 4) | 32) === 101 &&
					(rel.charCodeAt(start + 5) | 32) === 115 &&
					(rel.charCodeAt(start + 6) | 32) === 104 &&
					(rel.charCodeAt(start + 7) | 32) === 101 &&
					(rel.charCodeAt(start + 8) | 32) === 101 &&
					(rel.charCodeAt(start + 9) | 32) === 116
				) {
					isStylesheet = true;
					break;
				}
			}
		}
		if (!isStylesheet || !this.href) {
			this._sheet = null;
			return null;
		}
		if (!this._sheet) {
			this._sheet = createElementStyleSheet(this, false);
		}
		return this._sheet;
	}
}

export class VirtualHTMLStyleElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLStyleElement';
	}
	private _disabled = false;
	private _sheet: VirtualStyleSheet | null = null;

	get media(): string {
		return this.getAttribute('media') ?? '';
	}

	set media(value: string) {
		this.setAttribute('media', String(value));
	}

	get disabled(): boolean {
		return this._disabled;
	}

	set disabled(value: boolean) {
		this._disabled = Boolean(value);
		if (this._sheet) {
			this._sheet.disabled = this._disabled;
		}
	}

	get sheet(): VirtualStyleSheet | null {
		if (!this.isConnected) return null;
		if (!this._sheet) {
			this._sheet = createElementStyleSheet(this, true);
		}
		return this._sheet;
	}
}

export class VirtualHTMLTemplateElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTemplateElement';
	}
	readonly content: VirtualDocumentFragment;

	constructor(ownerDocument: VirtualDocument, nodeId: number, tagName: string) {
		super(ownerDocument, nodeId, tagName);
		this.content = ownerDocument
			._getTemplateContentsOwnerDocument()
			.createDocumentFragment();
		this.content._templateHost = this;
	}

	override get innerHTML(): string {
		return serializeChildren(this.content);
	}

	override set innerHTML(html: string) {
		while (this.content.childNodes.length > 0) {
			this.content.removeChild(this.content.childNodes[0]);
		}
		const tplDoc =
			this.content._ownerDocument ??
			this.ownerDocument!._getTemplateContentsOwnerDocument();
		const frag = parseHTMLFragment(html, tplDoc);
		this.content.appendChild(frag);
	}

	get shadowRootMode(): string {
		const attr = this.getAttribute('shadowrootmode');
		if (!attr || attr.length < 4) return '';
		if (attr === 'open') return 'open';
		if (attr === 'closed') return 'closed';
		const raw = attr.trim().toLowerCase();
		return raw === 'open' || raw === 'closed' ? raw : '';
	}

	set shadowRootMode(value: string) {
		this.setAttribute('shadowrootmode', String(value ?? ''));
	}

	get shadowRootDelegatesFocus(): boolean {
		return this.hasAttribute('shadowrootdelegatesfocus');
	}

	set shadowRootDelegatesFocus(value: boolean) {
		if (value) this.setAttribute('shadowrootdelegatesfocus', '');
		else this.removeAttribute('shadowrootdelegatesfocus');
	}

	get shadowRootClonable(): boolean {
		return this.hasAttribute('shadowrootclonable');
	}

	set shadowRootClonable(value: boolean) {
		if (value) this.setAttribute('shadowrootclonable', '');
		else this.removeAttribute('shadowrootclonable');
	}

	get shadowRootSerializable(): boolean {
		return this.hasAttribute('shadowrootserializable');
	}

	set shadowRootSerializable(value: boolean) {
		if (value) this.setAttribute('shadowrootserializable', '');
		else this.removeAttribute('shadowrootserializable');
	}

	override cloneNode(deep = false): VirtualElement {
		const ownerDoc = this._getOwningDocument()!;
		if (ownerDoc._onElementCreated) {
			return VirtualElement.prototype.cloneNode.call(this, deep);
		}
		const clone = createHtmlElementForTag(
			ownerDoc,
			this.localName,
		) as VirtualHTMLTemplateElement;
		for (const [k, v] of this._attrMap) {
			clone.setAttribute(k, v);
		}
		if (deep) {
			const tplDoc = clone.content._ownerDocument;
			for (const child of this.content.childNodes) {
				clone.content.appendChild(
					tplDoc ? tplDoc.importNode(child, true) : child.cloneNode(true),
				);
			}
		}
		return clone;
	}
}

export interface IFrameContentBinding {
	getContentDocument(): VirtualDocument | null;
	getContentWindow(): unknown;
}

const iframeContentBindings = new WeakMap<
	VirtualHTMLIFrameElement,
	IFrameContentBinding
>();
const docIFrameResolvers = new WeakMap<
	VirtualDocument,
	(iframe: VirtualHTMLIFrameElement) => IFrameContentBinding | null
>();

export function bindIFrameContent(
	iframe: VirtualHTMLIFrameElement,
	binding: IFrameContentBinding | null,
): void {
	if (binding) {
		iframeContentBindings.set(iframe, binding);
	} else {
		iframeContentBindings.delete(iframe);
	}
}

export function setDocumentIFrameResolver(
	doc: VirtualDocument,
	resolver:
		((iframe: VirtualHTMLIFrameElement) => IFrameContentBinding | null) | null,
): void {
	if (resolver) {
		docIFrameResolvers.set(doc, resolver);
	} else {
		docIFrameResolvers.delete(doc);
	}
}

export class VirtualHTMLIFrameElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLIFrameElement';
	}
	private _sandbox: VirtualAttributeTokenList | null = null;

	get src(): string {
		const raw = this._getAttributeInternal('src');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set src(value: string) {
		this._setAttributeInternal('src', String(value));
	}

	get srcdoc(): string {
		return this._getAttributeInternal('srcdoc') ?? '';
	}

	set srcdoc(value: string) {
		this._setAttributeInternal('srcdoc', String(value));
	}

	get name(): string {
		return this._getAttributeInternal('name') ?? '';
	}

	set name(value: string) {
		this._setAttributeInternal('name', String(value));
	}

	get sandbox(): VirtualAttributeTokenList {
		if (!this._sandbox) {
			this._sandbox = new VirtualAttributeTokenList(
				this,
				'sandbox',
				SANDBOX_TOKENS,
			);
		}
		return this._sandbox;
	}

	set sandbox(value: string) {
		this._setAttributeInternal('sandbox', String(value));
	}

	get allow(): string {
		return this._getAttributeInternal('allow') ?? '';
	}

	set allow(value: string) {
		this._setAttributeInternal('allow', String(value));
	}

	get width(): string {
		return this._getAttributeInternal('width') ?? '';
	}

	set width(value: string) {
		this._setAttributeInternal('width', String(value));
	}

	get height(): string {
		return this._getAttributeInternal('height') ?? '';
	}

	set height(value: string) {
		this._setAttributeInternal('height', String(value));
	}

	get loading(): string {
		const attr = this._getAttributeInternal('loading');
		if (!attr || attr === 'eager') return 'eager';
		if (attr === 'lazy') return 'lazy';
		return attr.length === 4 &&
			(attr.charCodeAt(0) | 32) === 108 &&
			attr.toLowerCase() === 'lazy'
			? 'lazy'
			: 'eager';
	}

	set loading(value: string) {
		this._setAttributeInternal('loading', String(value));
	}

	get referrerPolicy(): string {
		return getReferrerPolicy(this._getAttributeInternal('referrerpolicy'));
	}

	set referrerPolicy(value: string) {
		this._setAttributeInternal('referrerpolicy', String(value));
	}

	get allowFullscreen(): boolean {
		return this.hasAttribute('allowfullscreen');
	}

	set allowFullscreen(value: boolean) {
		setBooleanAttribute(this, 'allowfullscreen', Boolean(value));
	}

	get contentDocument(): VirtualDocument | null {
		const direct = iframeContentBindings.get(this);
		if (direct) return direct.getContentDocument();
		const doc = this.ownerDocument;
		if (doc) {
			const resolver = docIFrameResolvers.get(doc);
			if (resolver) {
				const resolved = resolver(this);
				if (resolved) return resolved.getContentDocument();
			}
		}
		return null;
	}

	get contentWindow(): unknown {
		const direct = iframeContentBindings.get(this);
		if (direct) return direct.getContentWindow();
		const doc = this.ownerDocument;
		if (doc) {
			const resolver = docIFrameResolvers.get(doc);
			if (resolver) {
				const resolved = resolver(this);
				if (resolved) return resolved.getContentWindow();
			}
		}
		return null;
	}
}

export class VirtualHTMLOptionElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLOptionElement';
	}
	private _dirtySelected = false;
	private _selected = false;

	get defaultSelected(): boolean {
		return this.hasAttribute('selected');
	}

	set defaultSelected(value: boolean) {
		setBooleanAttribute(this, 'selected', Boolean(value));
	}

	/** @internal */
	_hasExplicitSelected(): boolean {
		return this._dirtySelected ? this._selected : this.defaultSelected;
	}

	get selected(): boolean {
		const select = this.getParentSelect();
		if (select && !select.multiple) {
			return select.selectedOptions[0] === this;
		}
		return this._hasExplicitSelected();
	}

	set selected(value: boolean) {
		const next = Boolean(value);
		this._dirtySelected = true;
		this._selected = next;
		if (next) {
			const select = this.getParentSelect();
			if (select && !select.multiple) {
				for (const opt of select.options) {
					if (opt !== this) {
						opt._dirtySelected = true;
						opt._selected = false;
					}
				}
			}
		}
	}

	private getParentSelect(): VirtualHTMLSelectElement | null {
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (cur instanceof VirtualHTMLSelectElement) return cur;
			cur = cur.parentElement;
		}
		return null;
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
	}

	get text(): string {
		const s = this.textContent;
		let st = 0;
		let en = s.length;
		while (st < en) {
			const c = s.charCodeAt(st);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			st++;
		}
		while (en > st) {
			const c = s.charCodeAt(en - 1);
			if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) {
				break;
			}
			en--;
		}
		let out = '';
		let pos = st;
		let i = st;
		while (i < en) {
			const c = s.charCodeAt(i);
			if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
				out += s.slice(pos, i) + ' ';
				i++;
				while (i < en) {
					const nc = s.charCodeAt(i);
					if (
						nc !== 32 &&
						nc !== 9 &&
						nc !== 10 &&
						nc !== 13 &&
						nc !== 12 &&
						nc !== 11
					) {
						break;
					}
					i++;
				}
				pos = i;
			} else {
				i++;
			}
		}
		return pos === st ? s.slice(st, en) : out + s.slice(pos, en);
	}

	set text(value: string) {
		this.textContent = String(value);
	}

	get label(): string {
		const attr = this.getAttribute('label');
		return attr !== null && attr.length > 0 ? attr : this.text;
	}

	set label(value: string) {
		this.setAttribute('label', String(value));
	}

	get value(): string {
		const attr = this.getAttribute('value');
		return attr !== null ? attr : this.text;
	}

	set value(value: string) {
		this.setAttribute('value', String(value));
	}

	get form(): VirtualHTMLFormElement | null {
		return this.getParentSelect()?.form ?? null;
	}

	get index(): number {
		const select = this.getParentSelect();
		if (!select) return 0;
		const idx = select.options.indexOf(this);
		return idx >= 0 ? idx : 0;
	}

	/** @internal */
	_setSelectedInternal(selected: boolean): void {
		this._dirtySelected = true;
		this._selected = selected;
	}

	/** @internal */
	_reset(): void {
		this._dirtySelected = false;
		this._selected = false;
	}

	override cloneNode(deep = false): VirtualElement {
		const clone = super.cloneNode(deep) as VirtualHTMLOptionElement;
		clone._dirtySelected = this._dirtySelected;
		clone._selected = this._selected;
		const srcLive = this as unknown as {
			_liveSelected?: boolean;
			_liveSelectedDirty?: boolean;
		};
		const dstLive = clone as unknown as {
			_liveSelected?: boolean;
			_liveSelectedDirty?: boolean;
		};
		if (srcLive._liveSelectedDirty) {
			dstLive._liveSelected = srcLive._liveSelected;
			dstLive._liveSelectedDirty = true;
		}
		return clone;
	}
}

export class VirtualHTMLSelectElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLSelectElement';
	}
	private _customValidity = '';
	private _validity: VirtualValidityState | null = null;
	private _explicitNoneSelected = false;

	get type(): 'select-one' | 'select-multiple' {
		return this.multiple ? 'select-multiple' : 'select-one';
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
	}

	get multiple(): boolean {
		return this.hasAttribute('multiple');
	}

	set multiple(value: boolean) {
		setBooleanAttribute(this, 'multiple', Boolean(value));
	}

	get required(): boolean {
		return this.hasAttribute('required');
	}

	set required(value: boolean) {
		setBooleanAttribute(this, 'required', Boolean(value));
	}

	get size(): number {
		return parseNonNegativeInt(this.getAttribute('size'), 0);
	}

	set size(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
		this.setAttribute('size', String(n));
	}

	get autocomplete(): string {
		return this.getAttribute('autocomplete') ?? '';
	}

	set autocomplete(value: string) {
		this.setAttribute('autocomplete', String(value));
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	private _cachedOptions: VirtualHTMLOptionElement[] | null = null;
	private _cachedOptionsVer = -1;

	private _getOptionsInternal(): VirtualHTMLOptionElement[] {
		const doc = this._ownerDocument;
		if (this.isConnected && doc) {
			const ver = doc._layoutMutationVersion;
			if (this._cachedOptions !== null && this._cachedOptionsVer === ver) {
				return this._cachedOptions;
			}
		}
		const opts: VirtualHTMLOptionElement[] = [];
		const collect = (parent: VirtualNode): void => {
			let child = parent.firstChild;
			while (child) {
				if (child.nodeType === 1) {
					const el = child as VirtualElement;
					if (
						el instanceof VirtualHTMLOptionElement ||
						el.localName === 'option'
					) {
						opts.push(el as VirtualHTMLOptionElement);
					}
					if (el.firstChild) collect(el);
				}
				child = child.nextSibling;
			}
		};
		collect(this);
		if (this.isConnected && doc) {
			this._cachedOptions = opts;
			this._cachedOptionsVer = doc._layoutMutationVersion;
		} else {
			this._cachedOptions = null;
			this._cachedOptionsVer = -1;
		}
		return opts;
	}

	get options(): VirtualHTMLOptionElement[] & {
		item(index: number): VirtualHTMLOptionElement | null;
		namedItem(name: string): VirtualHTMLOptionElement | null;
	} {
		const list =
			this._getOptionsInternal().slice() as VirtualHTMLOptionElement[] & {
				item(index: number): VirtualHTMLOptionElement | null;
				namedItem(name: string): VirtualHTMLOptionElement | null;
			};
		Object.defineProperty(list, 'item', {
			value(index: number): VirtualHTMLOptionElement | null {
				const raw = Number(index);
				const i = Number.isFinite(raw) ? Math.trunc(raw) : 0;
				return i >= 0 && i < list.length ? list[i] : null;
			},
			configurable: true,
		});
		Object.defineProperty(list, 'namedItem', {
			value(name: string): VirtualHTMLOptionElement | null {
				const target = String(name);
				if (!target) return null;
				for (let i = 0; i < list.length; i++) {
					const opt = list[i];
					if (opt.id === target || opt.getAttribute('name') === target) {
						return opt;
					}
				}
				return null;
			},
			configurable: true,
		});
		return list;
	}

	get length(): number {
		return this._getOptionsInternal().length;
	}

	set length(nextLen: number) {
		const raw = Number(nextLen);
		const target = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0;
		const opts = this.options;
		if (target < opts.length) {
			for (let i = opts.length - 1; i >= target; i--) {
				opts[i].parentNode?.removeChild(opts[i]);
			}
		} else if (target > opts.length) {
			for (let i = opts.length; i < target; i++) {
				this.appendChild(
					createHtmlElementForTag(this.ownerDocument!, 'option'),
				);
			}
		}
	}

	private _optExplicitSelected(opt: VirtualHTMLOptionElement): boolean {
		if (typeof opt._hasExplicitSelected === 'function') {
			return opt._hasExplicitSelected();
		}
		const rawOpt = opt as unknown as {
			_liveSelectedDirty?: boolean;
			_liveSelected?: boolean;
		};
		return rawOpt._liveSelectedDirty
			? Boolean(rawOpt._liveSelected)
			: opt.hasAttribute('selected');
	}

	private _selectedIndexOf(opts: VirtualHTMLOptionElement[]): number {
		if (opts.length === 0) return -1;
		if (!this.multiple) {
			for (let i = opts.length - 1; i >= 0; i--) {
				if (this._optExplicitSelected(opts[i])) return i;
			}
			if (!this._explicitNoneSelected && this.size <= 1) {
				for (let i = 0; i < opts.length; i++) {
					if (!isFormControlDisabled(opts[i])) return i;
				}
			}
			return -1;
		}
		for (let i = 0; i < opts.length; i++) {
			if (this._optExplicitSelected(opts[i])) return i;
		}
		return -1;
	}

	/** @internal */
	_isImplicitlySelected(option: VirtualHTMLOptionElement): boolean {
		if (
			this.multiple ||
			this._explicitNoneSelected ||
			isFormControlDisabled(option)
		) {
			return false;
		}
		const opts = this._getOptionsInternal();
		for (let i = 0; i < opts.length; i++) {
			if (this._optExplicitSelected(opts[i])) return false;
		}
		for (let i = 0; i < opts.length; i++) {
			if (!isFormControlDisabled(opts[i])) return opts[i] === option;
		}
		return false;
	}

	get selectedOptions(): VirtualHTMLOptionElement[] {
		const opts = this._getOptionsInternal();
		if (this.multiple) {
			return opts.filter((o) => o.selected);
		}
		const idx = this._selectedIndexOf(opts);
		return idx >= 0 && idx < opts.length ? [opts[idx]] : [];
	}

	get selectedIndex(): number {
		return this._selectedIndexOf(this._getOptionsInternal());
	}

	private _setOptionSelected(
		opt: VirtualHTMLOptionElement,
		selected: boolean,
	): void {
		if (typeof opt._setSelectedInternal === 'function') {
			opt._setSelectedInternal(selected);
		} else {
			const rawOpt = opt as unknown as {
				_liveSelectedDirty?: boolean;
				_liveSelected?: boolean;
				_invalidateStyleState?: () => void;
			};
			const prev = opt.selected;
			rawOpt._liveSelectedDirty = true;
			rawOpt._liveSelected = selected;
			if (prev !== selected) rawOpt._invalidateStyleState?.();
		}
	}

	set selectedIndex(index: number) {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		const opts = this._getOptionsInternal();
		for (let i = 0; i < opts.length; i++) {
			this._setOptionSelected(opts[i], i === idx);
		}
		this._explicitNoneSelected = idx < 0 || idx >= opts.length;
	}

	get value(): string {
		const opts = this._getOptionsInternal();
		const idx = this._selectedIndexOf(opts);
		return idx >= 0 && idx < opts.length ? opts[idx].value : '';
	}

	set value(val: string) {
		const target = String(val);
		const opts = this.options;
		let matched = false;
		for (const opt of opts) {
			if (!matched && opt.value === target) {
				this._setOptionSelected(opt, true);
				matched = true;
			} else {
				this._setOptionSelected(opt, false);
			}
		}
		this._explicitNoneSelected = !matched;
	}

	item(index: number): VirtualHTMLOptionElement | null {
		const opts = this.options;
		const idx = index >>> 0;
		return idx < opts.length ? opts[idx] : null;
	}

	namedItem(name: string): VirtualHTMLOptionElement | null {
		const key = String(name);
		for (const opt of this.options) {
			if (opt.id === key || opt.getAttribute('name') === key) {
				return opt;
			}
		}
		return null;
	}

	add(
		element: VirtualHTMLElement,
		before?: VirtualHTMLElement | number | null,
	): void {
		if (typeof before === 'number') {
			const ref = this.item(before);
			if (ref && ref.parentNode === this) {
				this.insertBefore(element, ref);
			} else {
				this.appendChild(element);
			}
			return;
		}
		if (before && before.parentNode === this) {
			this.insertBefore(element, before);
		} else {
			this.appendChild(element);
		}
	}

	override remove(index?: number): void {
		if (typeof index === 'number') {
			const opt = this.item(Math.trunc(index));
			if (opt) opt.parentNode?.removeChild(opt);
			return;
		}
		super.remove();
	}

	get willValidate(): boolean {
		return !isFormControlDisabled(this) && !isInsideDatalist(this);
	}

	private computeValidity(): ValidityFlags {
		const flags = emptyValidityFlags();
		if (!this.willValidate) return flags;
		if ((this._customValidity ?? '').length > 0) flags.customError = true;
		if (this.required) {
			const selected = this.selectedOptions;
			if (selected.length === 0) {
				flags.valueMissing = true;
			} else if (
				!this.multiple &&
				this.size <= 1 &&
				selected[0].value === '' &&
				selected[0].parentNode === this &&
				this.options[0] === selected[0]
			) {
				flags.valueMissing = true;
			}
		}
		return flags;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => this.computeValidity());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return formatValidationMessage(
			this.computeValidity(),
			this._customValidity ?? '',
		);
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	checkValidity(): boolean {
		if (this.validity.valid) return true;
		this.dispatchEvent(
			new VirtualEvent('invalid', { bubbles: false, cancelable: true }),
		);
		return false;
	}

	reportValidity(): boolean {
		return this.checkValidity();
	}

	/** @internal */
	_reset(): void {
		this._explicitNoneSelected = false;
		for (const opt of this.options) {
			if (typeof opt._reset === 'function') {
				opt._reset();
			} else {
				const rawOpt = opt as unknown as {
					_liveSelectedDirty?: boolean;
					_liveSelected?: boolean;
					_invalidateStyleState?: () => void;
				};
				const prev = opt.selected;
				rawOpt._liveSelectedDirty = false;
				rawOpt._liveSelected = false;
				if (prev !== opt.selected) rawOpt._invalidateStyleState?.();
			}
		}
	}
}

export class VirtualHTMLTextAreaElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTextAreaElement';
	}
	private _dirtyValue = false;
	private _value = '';
	private _customValidity = '';
	private _selectionStart = 0;
	private _selectionEnd = 0;
	private _selectionDirection: 'forward' | 'backward' | 'none' = 'none';
	private _validity: VirtualValidityState | null = null;

	get type(): 'textarea' {
		return 'textarea';
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get defaultValue(): string {
		return this.textContent;
	}

	set defaultValue(value: string) {
		this.textContent = String(value);
	}

	get value(): string {
		const raw = this._dirtyValue ? this._value : this.defaultValue;
		return normalizeCrLf(raw);
	}

	set value(val: string) {
		const raw = val === null ? '' : String(val);
		const next = normalizeCrLf(raw);
		this._dirtyValue = true;
		this._value = next;
		const len = next.length;
		if (this._selectionStart > len) this._selectionStart = len;
		if (this._selectionEnd > len) this._selectionEnd = len;
		const doc = this._ownerDocument;
		if (doc && !doc._suppressHostValueSync && this.nodeId > 0) {
			doc._onValueChange?.(this.nodeId, next);
		}
	}

	get textLength(): number {
		return this.value.length;
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		setBooleanAttribute(this, 'disabled', Boolean(value));
	}

	get readOnly(): boolean {
		return this.hasAttribute('readonly');
	}

	set readOnly(value: boolean) {
		setBooleanAttribute(this, 'readonly', Boolean(value));
	}

	get required(): boolean {
		return this.hasAttribute('required');
	}

	set required(value: boolean) {
		setBooleanAttribute(this, 'required', Boolean(value));
	}

	get placeholder(): string {
		return this.getAttribute('placeholder') ?? '';
	}

	set placeholder(value: string) {
		this.setAttribute('placeholder', String(value));
	}

	get rows(): number {
		return parsePositiveInt(this.getAttribute('rows'), 2);
	}

	set rows(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 2;
		this.setAttribute('rows', String(n > 0 ? n : 2));
	}

	get cols(): number {
		return parsePositiveInt(this.getAttribute('cols'), 20);
	}

	set cols(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 20;
		this.setAttribute('cols', String(n > 0 ? n : 20));
	}

	get wrap(): string {
		return this.getAttribute('wrap') ?? 'soft';
	}

	set wrap(value: string) {
		this.setAttribute('wrap', String(value));
	}

	get maxLength(): number {
		return parseNonNegativeInt(this.getAttribute('maxlength'), -1);
	}

	set maxLength(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		if (n < 0) {
			throw new DOMException(
				'maxLength must be non-negative',
				'IndexSizeError',
			);
		}
		this.setAttribute('maxlength', String(n));
	}

	get minLength(): number {
		return parseNonNegativeInt(this.getAttribute('minlength'), -1);
	}

	set minLength(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) ? Math.trunc(raw) : 0;
		if (n < 0) {
			throw new DOMException(
				'minLength must be non-negative',
				'IndexSizeError',
			);
		}
		this.setAttribute('minlength', String(n));
	}

	get autocomplete(): string {
		return this.getAttribute('autocomplete') ?? '';
	}

	set autocomplete(value: string) {
		this.setAttribute('autocomplete', String(value));
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	get willValidate(): boolean {
		return (
			!isFormControlDisabled(this) && !this.readOnly && !isInsideDatalist(this)
		);
	}

	private computeValidity(): ValidityFlags {
		const flags = emptyValidityFlags();
		if (!this.willValidate) return flags;
		if ((this._customValidity ?? '').length > 0) flags.customError = true;
		const val = this.value;
		if (this.required && val.length === 0) flags.valueMissing = true;
		const minLen = this.minLength;
		if (minLen >= 0 && val.length > 0 && val.length < minLen) {
			flags.tooShort = true;
		}
		const maxLen = this.maxLength;
		if (maxLen >= 0 && val.length > maxLen) {
			flags.tooLong = true;
		}
		return flags;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => this.computeValidity());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return formatValidationMessage(
			this.computeValidity(),
			this._customValidity ?? '',
		);
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	checkValidity(): boolean {
		if (this.validity.valid) return true;
		this.dispatchEvent(
			new VirtualEvent('invalid', { bubbles: false, cancelable: true }),
		);
		return false;
	}

	reportValidity(): boolean {
		return this.checkValidity();
	}

	get selectionStart(): number {
		return this._selectionStart ?? 0;
	}

	set selectionStart(pos: number) {
		const raw = Math.trunc(pos);
		const n = Number.isFinite(raw)
			? Math.max(0, Math.min(this.value.length, raw))
			: 0;
		this._selectionStart = n;
		if ((this._selectionEnd ?? 0) < n) this._selectionEnd = n;
	}

	get selectionEnd(): number {
		return this._selectionEnd ?? 0;
	}

	set selectionEnd(pos: number) {
		const raw = Math.trunc(pos);
		const n = Number.isFinite(raw)
			? Math.max(0, Math.min(this.value.length, raw))
			: 0;
		this._selectionEnd = n;
		if ((this._selectionStart ?? 0) > n) this._selectionStart = n;
	}

	get selectionDirection(): 'forward' | 'backward' | 'none' {
		return this._selectionDirection ?? 'none';
	}

	set selectionDirection(dir: 'forward' | 'backward' | 'none') {
		if (dir === 'forward' || dir === 'backward' || dir === 'none') {
			this._selectionDirection = dir;
		}
	}

	select(): void {
		this._selectionStart = 0;
		this._selectionEnd = this.value.length;
		this._selectionDirection = 'none';
		this.dispatchEvent(
			new VirtualEvent('select', { bubbles: true, cancelable: false }),
		);
	}

	setSelectionRange(
		start: number | null,
		end: number | null,
		direction: 'forward' | 'backward' | 'none' = 'none',
	): void {
		const len = this.value.length;
		const rawS = Math.trunc(start ?? 0);
		const rawE = end === null || end === undefined ? len : Math.trunc(end);
		const e = Number.isFinite(rawE) ? Math.max(0, Math.min(len, rawE)) : 0;
		const s = Number.isFinite(rawS) ? Math.max(0, Math.min(e, rawS)) : 0;
		this._selectionStart = s;
		this._selectionEnd = e;
		this._selectionDirection =
			direction === 'forward' || direction === 'backward' ? direction : 'none';
	}

	setRangeText(
		replacement: string,
		start?: number,
		end?: number,
		selectionMode: 'select' | 'start' | 'end' | 'preserve' = 'preserve',
	): void {
		if (
			selectionMode !== 'select' &&
			selectionMode !== 'start' &&
			selectionMode !== 'end' &&
			selectionMode !== 'preserve'
		) {
			throw new TypeError(
				`Failed to execute 'setRangeText': The provided value '${String(selectionMode)}' is not a valid enum value of type SelectionMode.`,
			);
		}
		const rep = String(replacement);
		const val = this.value;
		const len = val.length;
		let s: number;
		let e: number;
		if (start === undefined && end === undefined) {
			s = this.selectionStart ?? 0;
			e = this.selectionEnd ?? 0;
		} else {
			const rawS = Number(start ?? 0);
			const rawE = Number(end ?? len);
			if (rawS > rawE) {
				throw new DOMException(
					'The index provided is greater than the end index.',
					'IndexSizeError',
				);
			}
			s = Math.max(
				0,
				Math.min(len, Number.isFinite(rawS) ? Math.trunc(rawS) : 0),
			);
			e = Math.max(
				0,
				Math.min(len, Number.isFinite(rawE) ? Math.trunc(rawE) : len),
			);
		}

		let newSelStart = this.selectionStart ?? 0;
		let newSelEnd = this.selectionEnd ?? 0;
		const next = val.slice(0, s) + rep + val.slice(e);
		const repLen = rep.length;
		const delta = repLen - (e - s);

		if (selectionMode === 'select') {
			newSelStart = s;
			newSelEnd = s + repLen;
		} else if (selectionMode === 'start') {
			newSelStart = s;
			newSelEnd = s;
		} else if (selectionMode === 'end') {
			newSelStart = s + repLen;
			newSelEnd = newSelStart;
		} else {
			const repEnd = s + repLen;
			if (newSelStart > e) {
				newSelStart += delta;
			} else if (newSelStart > s) {
				newSelStart = s;
			}
			if (newSelEnd > e) {
				newSelEnd += delta;
			} else if (newSelEnd > s) {
				newSelEnd = repEnd;
			}
		}

		this.value = next;
		const nextLen = next.length;
		this._selectionStart = Math.max(0, Math.min(nextLen, newSelStart));
		this._selectionEnd = Math.max(
			this._selectionStart,
			Math.min(nextLen, newSelEnd),
		);
	}

	/** @internal */
	_reset(): void {
		this._dirtyValue = false;
		this._value = '';
		const len = this.value.length;
		if (this._selectionStart > len) this._selectionStart = len;
		if (this._selectionEnd > len) this._selectionEnd = len;
		this._selectionDirection = 'none';
	}

	override cloneNode(deep = false): VirtualElement {
		const clone = super.cloneNode(deep) as VirtualHTMLTextAreaElement;
		clone._dirtyValue = this._dirtyValue;
		clone._value = this._value;
		const srcLive = this as unknown as {
			_liveValue?: string;
			_liveValueDirty?: boolean;
		};
		const dstLive = clone as unknown as {
			_liveValue?: string;
			_liveValueDirty?: boolean;
		};
		if (srcLive._liveValueDirty) {
			dstLive._liveValue = srcLive._liveValue;
			dstLive._liveValueDirty = true;
		}
		return clone;
	}
}

function isPlayableVideoMime(mime: string): boolean {
	return mime === 'video/mp4' || mime === 'video/webm' || mime === 'video/ogg';
}

function isPlayableAudioMime(mime: string): boolean {
	return (
		mime === 'audio/mpeg' ||
		mime === 'audio/mp3' ||
		mime === 'audio/mp4' ||
		mime === 'audio/ogg' ||
		mime === 'audio/webm' ||
		mime === 'audio/wav' ||
		mime === 'audio/wave' ||
		mime === 'audio/aac' ||
		mime === 'audio/flac'
	);
}

const PLAYABLE_VIDEO_CODECS_MP4_RE =
	/^(avc[13]\.[0-9a-f]{4,6}|h264|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*|mp4v\.[0-9A-Za-z.]+)$/i;
const PLAYABLE_AUDIO_CODECS_MP4_RE =
	/^(mp4a(?:\.[0-9a-f]+)*|aac|opus|flac|mp3)$/i;
const PLAYABLE_VIDEO_CODECS_WEBM_RE =
	/^(vp8(?:\.[0-9]+)*|vp0?9(?:\.[0-9]+)*|av0?1(?:\.[0-9A-Za-z]+)*)$/i;
const PLAYABLE_AUDIO_CODECS_WEBM_RE = /^(opus|vorbis)$/i;
const PLAYABLE_VIDEO_CODECS_OGG_RE = /^(theora|vp8)$/i;
const PLAYABLE_AUDIO_CODECS_OGG_RE = /^(vorbis|opus|flac)$/i;
const PLAYABLE_AUDIO_CODECS_WAV_RE = /^(1|3|pcm)$/i;
const PLAYABLE_AUDIO_CODECS_MPEG_RE = /^(mp3|mpeg|mp4a\.(?:69|6b|40\.34))$/i;
const PLAYABLE_AUDIO_CODECS_AAC_RE = /^(aac|mp4a(?:\.[0-9a-f]+)*)$/i;
const PLAYABLE_AUDIO_CODECS_FLAC_RE = /^flac$/i;

function isSupportedMediaCodec(essence: string, codec: string): boolean {
	if (essence === 'video/mp4') {
		return (
			PLAYABLE_VIDEO_CODECS_MP4_RE.test(codec) ||
			PLAYABLE_AUDIO_CODECS_MP4_RE.test(codec)
		);
	}
	if (essence === 'audio/mp4') {
		return PLAYABLE_AUDIO_CODECS_MP4_RE.test(codec);
	}
	if (essence === 'video/webm') {
		if (
			codec === 'vp8' ||
			codec === 'vp9' ||
			codec === 'vp09' ||
			codec === 'av1' ||
			codec === 'av01' ||
			codec === 'opus' ||
			codec === 'vorbis'
		)
			return true;
		return (
			PLAYABLE_VIDEO_CODECS_WEBM_RE.test(codec) ||
			PLAYABLE_AUDIO_CODECS_WEBM_RE.test(codec)
		);
	}
	if (essence === 'audio/webm') {
		if (codec === 'opus' || codec === 'vorbis') return true;
		return PLAYABLE_AUDIO_CODECS_WEBM_RE.test(codec);
	}
	if (essence === 'video/ogg') {
		if (
			codec === 'theora' ||
			codec === 'vp8' ||
			codec === 'vorbis' ||
			codec === 'opus' ||
			codec === 'flac'
		)
			return true;
		return (
			PLAYABLE_VIDEO_CODECS_OGG_RE.test(codec) ||
			PLAYABLE_AUDIO_CODECS_OGG_RE.test(codec)
		);
	}
	if (essence === 'audio/ogg') {
		if (codec === 'vorbis' || codec === 'opus' || codec === 'flac') return true;
		return PLAYABLE_AUDIO_CODECS_OGG_RE.test(codec);
	}
	if (essence === 'audio/wav' || essence === 'audio/wave') {
		if (codec === '1' || codec === '3' || codec === 'pcm') return true;
		return PLAYABLE_AUDIO_CODECS_WAV_RE.test(codec);
	}
	if (essence === 'audio/mpeg' || essence === 'audio/mp3') {
		if (codec === 'mp3' || codec === 'mpeg') return true;
		return PLAYABLE_AUDIO_CODECS_MPEG_RE.test(codec);
	}
	if (essence === 'audio/aac') {
		if (codec === 'aac' || codec === 'mp4a') return true;
		return PLAYABLE_AUDIO_CODECS_AAC_RE.test(codec);
	}
	if (essence === 'audio/flac') {
		if (codec === 'flac') return true;
		return codec.length === 4 && PLAYABLE_AUDIO_CODECS_FLAC_RE.test(codec);
	}
	return false;
}

export class VirtualHTMLMediaElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLMediaElement';
	}
	static readonly NETWORK_EMPTY = 0;
	static readonly NETWORK_IDLE = 1;
	static readonly NETWORK_LOADING = 2;
	static readonly NETWORK_NO_SOURCE = 3;

	static readonly HAVE_NOTHING = 0;
	static readonly HAVE_METADATA = 1;
	static readonly HAVE_CURRENT_DATA = 2;
	static readonly HAVE_FUTURE_DATA = 3;
	static readonly HAVE_ENOUGH_DATA = 4;

	readonly NETWORK_EMPTY = 0;
	readonly NETWORK_IDLE = 1;
	readonly NETWORK_LOADING = 2;
	readonly NETWORK_NO_SOURCE = 3;

	readonly HAVE_NOTHING = 0;
	readonly HAVE_METADATA = 1;
	readonly HAVE_CURRENT_DATA = 2;
	readonly HAVE_FUTURE_DATA = 3;
	readonly HAVE_ENOUGH_DATA = 4;

	private _currentTime = 0;
	private _duration = Number.NaN;
	private _paused = true;
	private _ended = false;
	private _muted: boolean | null = null;
	private _volume = 1;
	private _readyState = 0;
	private _networkState = 0;
	private _playbackRate = 1;
	private _defaultPlaybackRate = 1;

	get src(): string {
		const raw = this.getAttribute('src');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set src(value: string) {
		this.setAttribute('src', String(value));
	}

	get currentSrc(): string {
		return this.src;
	}

	get currentTime(): number {
		return this._currentTime;
	}

	set currentTime(value: number) {
		const n = Number(value);
		if (!Number.isFinite(n)) {
			throw new TypeError(
				"Failed to set the 'currentTime' property on 'HTMLMediaElement': The provided double value is non-finite.",
			);
		}
		this._currentTime = Math.max(0, n);
	}

	get duration(): number {
		return this._duration;
	}

	get paused(): boolean {
		return this._paused;
	}

	get ended(): boolean {
		return this._ended;
	}

	get defaultMuted(): boolean {
		return this.hasAttribute('muted');
	}

	set defaultMuted(value: boolean) {
		setBooleanAttribute(this, 'muted', Boolean(value));
	}

	get muted(): boolean {
		return this._muted !== null ? this._muted : this.defaultMuted;
	}

	set muted(value: boolean) {
		const next = Boolean(value);
		if (this.muted !== next) {
			this._muted = next;
			this.dispatchEvent(
				new VirtualEvent('volumechange', { bubbles: false, cancelable: false }),
			);
		}
	}

	get volume(): number {
		return this._volume;
	}

	set volume(value: number) {
		const n = Number(value);
		if (!Number.isFinite(n)) {
			throw new TypeError(
				"Failed to set the 'volume' property on 'HTMLMediaElement': The provided double value is non-finite.",
			);
		}
		if (n < 0 || n > 1) {
			throw new DOMException(
				'volume must be between 0.0 and 1.0',
				'IndexSizeError',
			);
		}
		if (this._volume !== n) {
			this._volume = n;
			this.dispatchEvent(
				new VirtualEvent('volumechange', { bubbles: false, cancelable: false }),
			);
		}
	}

	get playbackRate(): number {
		return this._playbackRate;
	}

	set playbackRate(value: number) {
		const n = Number(value);
		if (!Number.isFinite(n)) {
			throw new TypeError(
				"Failed to set the 'playbackRate' property on 'HTMLMediaElement': The provided double value is non-finite.",
			);
		}
		this._playbackRate = n;
	}

	get defaultPlaybackRate(): number {
		return this._defaultPlaybackRate;
	}

	set defaultPlaybackRate(value: number) {
		const n = Number(value);
		if (!Number.isFinite(n)) {
			throw new TypeError(
				"Failed to set the 'defaultPlaybackRate' property on 'HTMLMediaElement': The provided double value is non-finite.",
			);
		}
		this._defaultPlaybackRate = n;
	}

	get loop(): boolean {
		return this.hasAttribute('loop');
	}

	set loop(value: boolean) {
		setBooleanAttribute(this, 'loop', Boolean(value));
	}

	get autoplay(): boolean {
		return this.hasAttribute('autoplay');
	}

	set autoplay(value: boolean) {
		setBooleanAttribute(this, 'autoplay', Boolean(value));
	}

	get controls(): boolean {
		return this.hasAttribute('controls');
	}

	set controls(value: boolean) {
		setBooleanAttribute(this, 'controls', Boolean(value));
	}

	get preload(): string {
		const attr = this.getAttribute('preload');
		if (!attr) return '';
		const len = attr.length;
		if (len !== 4 && len !== 8) return '';
		if (attr === 'none' || attr === 'metadata' || attr === 'auto') return attr;
		const raw = attr.toLowerCase();
		if (raw === 'none' || raw === 'metadata' || raw === 'auto') return raw;
		return '';
	}

	set preload(value: string) {
		this.setAttribute('preload', String(value));
	}

	get crossOrigin(): string | null {
		return normalizeCrossOrigin(this.getAttribute('crossorigin'));
	}

	set crossOrigin(value: string | null) {
		if (value === null) {
			this.removeAttribute('crossorigin');
		} else {
			this.setAttribute('crossorigin', String(value));
		}
	}

	get readyState(): number {
		return this._readyState;
	}

	get networkState(): number {
		return this._networkState;
	}

	get seeking(): boolean {
		return false;
	}

	get error(): { code: number; message: string } | null {
		return null;
	}

	play(): Promise<void> {
		if (this._paused) {
			this._paused = false;
			this._ended = false;
			this.dispatchEvent(
				new VirtualEvent('play', { bubbles: false, cancelable: false }),
			);
		}
		return Promise.resolve();
	}

	pause(): void {
		if (!this._paused) {
			this._paused = true;
			this.dispatchEvent(
				new VirtualEvent('pause', { bubbles: false, cancelable: false }),
			);
		}
	}

	load(): void {
		const wasLoaded =
			this._networkState !== VirtualHTMLMediaElement.NETWORK_EMPTY;
		this._paused = true;
		this._ended = false;
		this._currentTime = 0;
		this._duration = Number.NaN;
		this._readyState = VirtualHTMLMediaElement.HAVE_NOTHING;
		this._networkState = this.src
			? VirtualHTMLMediaElement.NETWORK_IDLE
			: VirtualHTMLMediaElement.NETWORK_EMPTY;
		if (wasLoaded) {
			this.dispatchEvent(
				new VirtualEvent('emptied', { bubbles: false, cancelable: false }),
			);
		}
	}

	canPlayType(type: string): '' | 'maybe' | 'probably' {
		const raw = String(type ?? '').trim();
		if (!raw) return '';
		const semiIdx = raw.indexOf(';');
		const essence = (semiIdx === -1 ? raw : raw.slice(0, semiIdx))
			.trim()
			.toLowerCase();
		const isSupported =
			isPlayableAudioMime(essence) ||
			(this.localName !== 'audio' && isPlayableVideoMime(essence));
		if (!isSupported) return '';
		let hasCodecs = false;
		if (semiIdx !== -1) {
			const rawParams = raw.slice(semiIdx + 1).trim();
			if (rawParams) {
				let pos = 0;
				const pLen = rawParams.length;
				while (pos <= pLen) {
					let semi = rawParams.indexOf(';', pos);
					if (semi === -1) semi = pLen;
					const part = rawParams.slice(pos, semi).trim();
					pos = semi + 1;
					if (!part) continue;
					const eqIdx = part.indexOf('=');
					if (eqIdx === -1) return '';
					let ks = 0;
					let ke = eqIdx;
					while (ks < ke && part.charCodeAt(ks) <= 32) ks++;
					while (ke > ks && part.charCodeAt(ke - 1) <= 32) ke--;
					if (
						ke - ks !== 6 ||
						(part.charCodeAt(ks) | 32) !== 99 ||
						(part.charCodeAt(ks + 1) | 32) !== 111 ||
						(part.charCodeAt(ks + 2) | 32) !== 100 ||
						(part.charCodeAt(ks + 3) | 32) !== 101 ||
						(part.charCodeAt(ks + 4) | 32) !== 99 ||
						(part.charCodeAt(ks + 5) | 32) !== 115
					)
						continue;
					let val = part.slice(eqIdx + 1).trim();
					if (
						(val.startsWith('"') && val.endsWith('"')) ||
						(val.startsWith("'") && val.endsWith("'"))
					) {
						val = val.slice(1, -1).trim();
					}
					hasCodecs = true;
					if (!val) return '';
					let cPos = 0;
					const vLen = val.length;
					while (cPos <= vLen) {
						let comma = val.indexOf(',', cPos);
						if (comma === -1) comma = vLen;
						const codec = val.slice(cPos, comma).trim();
						if (!codec || !isSupportedMediaCodec(essence, codec)) {
							return '';
						}
						cPos = comma + 1;
					}
				}
			}
		}
		if (
			hasCodecs ||
			essence === 'audio/mpeg' ||
			essence === 'audio/mp3' ||
			essence === 'audio/wav' ||
			essence === 'audio/wave' ||
			essence === 'audio/flac'
		) {
			return 'probably';
		}
		return 'maybe';
	}
}

export class VirtualHTMLVideoElement extends VirtualHTMLMediaElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLVideoElement';
	}
	get width(): number {
		return parseNonNegativeInt(this.getAttribute('width'), 0);
	}

	set width(value: number) {
		const raw = Number(value);
		this.setAttribute(
			'width',
			String(Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0),
		);
	}

	get height(): number {
		return parseNonNegativeInt(this.getAttribute('height'), 0);
	}

	set height(value: number) {
		const raw = Number(value);
		this.setAttribute(
			'height',
			String(Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : 0),
		);
	}

	get videoWidth(): number {
		return 0;
	}

	get videoHeight(): number {
		return 0;
	}

	get poster(): string {
		const raw = this.getAttribute('poster');
		return raw === null ? '' : resolveDocumentUrl(this.ownerDocument, raw);
	}

	set poster(value: string) {
		this.setAttribute('poster', String(value));
	}

	get playsInline(): boolean {
		return this.hasAttribute('playsinline');
	}

	set playsInline(value: boolean) {
		setBooleanAttribute(this, 'playsinline', Boolean(value));
	}

	get disablePictureInPicture(): boolean {
		return this.hasAttribute('disablepictureinpicture');
	}

	set disablePictureInPicture(value: boolean) {
		setBooleanAttribute(this, 'disablepictureinpicture', Boolean(value));
	}
}

export class VirtualHTMLAudioElement extends VirtualHTMLMediaElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLAudioElement';
	}
}

export class VirtualHTMLTableElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTableElement';
	}
	private firstChildByTag(tag: string): VirtualHTMLElement | null {
		for (const child of this.children) {
			if (child.localName === tag) return child as VirtualHTMLElement;
		}
		return null;
	}

	get caption(): VirtualHTMLElement | null {
		return this.firstChildByTag('caption');
	}

	set caption(el: VirtualHTMLElement | null) {
		if (el !== null && el.localName !== 'caption') {
			throw new DOMException(
				'caption must be a caption element',
				'HierarchyRequestError',
			);
		}
		this.deleteCaption();
		if (el) {
			this.insertBefore(el, this.firstChild);
		}
	}

	get tHead(): VirtualHTMLElement | null {
		return this.firstChildByTag('thead');
	}

	set tHead(el: VirtualHTMLElement | null) {
		if (el !== null && el.localName !== 'thead') {
			throw new DOMException(
				'tHead must be a thead element',
				'HierarchyRequestError',
			);
		}
		this.deleteTHead();
		if (el) {
			const cap = this.caption;
			this.insertBefore(el, cap ? cap.nextSibling : this.firstChild);
		}
	}

	get tFoot(): VirtualHTMLElement | null {
		return this.firstChildByTag('tfoot');
	}

	set tFoot(el: VirtualHTMLElement | null) {
		if (el !== null && el.localName !== 'tfoot') {
			throw new DOMException(
				'tFoot must be a tfoot element',
				'HierarchyRequestError',
			);
		}
		this.deleteTFoot();
		if (el) {
			this.appendChild(el);
		}
	}

	get tBodies(): VirtualHTMLElement[] {
		const out: VirtualHTMLElement[] = [];
		const kids = this._childNodes;
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i];
			if (c.nodeType === 1 && (c as VirtualElement).localName === 'tbody') {
				out.push(c as VirtualHTMLElement);
			}
		}
		return out;
	}

	get rows(): VirtualHTMLElement[] {
		let headRows: VirtualHTMLElement[] | null = null;
		const bodyRows: VirtualHTMLElement[] = [];
		let footRows: VirtualHTMLElement[] | null = null;

		const topChildren = this._childNodes;
		for (let i = 0; i < topChildren.length; i++) {
			const child = topChildren[i];
			if (child.nodeType !== 1) continue;
			const tag = (child as VirtualHTMLElement).localName;
			if (tag === 'thead') {
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						if (headRows === null) headRows = [];
						headRows.push(tr as VirtualHTMLElement);
					}
				}
			} else if (tag === 'tbody') {
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						bodyRows.push(tr as VirtualHTMLElement);
					}
				}
			} else if (tag === 'tr') {
				bodyRows.push(child as VirtualHTMLElement);
			} else if (tag === 'tfoot') {
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						if (footRows === null) footRows = [];
						footRows.push(tr as VirtualHTMLElement);
					}
				}
			}
		}

		if (headRows === null && footRows === null) {
			return bodyRows;
		}
		const out: VirtualHTMLElement[] = [];
		if (headRows !== null) {
			for (let i = 0; i < headRows.length; i++) out.push(headRows[i]);
		}
		for (let i = 0; i < bodyRows.length; i++) out.push(bodyRows[i]);
		if (footRows !== null) {
			for (let i = 0; i < footRows.length; i++) out.push(footRows[i]);
		}
		return out;
	}

	createCaption(): VirtualHTMLElement {
		const existing = this.caption;
		if (existing) return existing;
		const cap = createHtmlElementForTag(
			this.ownerDocument!,
			'caption',
		) as VirtualHTMLElement;
		this.insertBefore(cap, this.firstChild);
		return cap;
	}

	deleteCaption(): void {
		const existing = this.caption;
		if (existing) this.removeChild(existing);
	}

	createTHead(): VirtualHTMLElement {
		const existing = this.tHead;
		if (existing) return existing;
		const thead = createHtmlElementForTag(
			this.ownerDocument!,
			'thead',
		) as VirtualHTMLElement;
		const cap = this.caption;
		this.insertBefore(thead, cap ? cap.nextSibling : this.firstChild);
		return thead;
	}

	deleteTHead(): void {
		const existing = this.tHead;
		if (existing) this.removeChild(existing);
	}

	createTFoot(): VirtualHTMLElement {
		const existing = this.tFoot;
		if (existing) return existing;
		const tfoot = createHtmlElementForTag(
			this.ownerDocument!,
			'tfoot',
		) as VirtualHTMLElement;
		this.appendChild(tfoot);
		return tfoot;
	}

	deleteTFoot(): void {
		const existing = this.tFoot;
		if (existing) this.removeChild(existing);
	}

	createTBody(): VirtualHTMLElement {
		const tbody = createHtmlElementForTag(
			this.ownerDocument!,
			'tbody',
		) as VirtualHTMLElement;
		this.appendChild(tbody);
		return tbody;
	}

	private _locateRowLast(): {
		count: number;
		target: VirtualHTMLElement | null;
		last: VirtualHTMLElement | null;
	} {
		const topChildren = this._childNodes;
		let hasHead = false;
		let hasBodyOrRow = false;
		for (let i = topChildren.length - 1; i >= 0; i--) {
			const child = topChildren[i];
			if (child.nodeType !== 1) continue;
			const tag = (child as VirtualHTMLElement).localName;
			if (tag === 'tfoot') {
				const kids = child._childNodes;
				for (let j = kids.length - 1; j >= 0; j--) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						return {
							count: 1,
							target: null,
							last: tr as VirtualHTMLElement,
						};
					}
				}
			} else if (tag === 'tbody' || tag === 'tr') {
				hasBodyOrRow = true;
			} else if (tag === 'thead') {
				hasHead = true;
			}
		}
		if (hasBodyOrRow) {
			for (let i = topChildren.length - 1; i >= 0; i--) {
				const child = topChildren[i];
				if (child.nodeType !== 1) continue;
				const tag = (child as VirtualHTMLElement).localName;
				if (tag === 'tbody') {
					const kids = child._childNodes;
					for (let j = kids.length - 1; j >= 0; j--) {
						const tr = kids[j];
						if (
							tr.nodeType === 1 &&
							(tr as VirtualHTMLElement).localName === 'tr'
						) {
							return {
								count: 1,
								target: null,
								last: tr as VirtualHTMLElement,
							};
						}
					}
				} else if (tag === 'tr') {
					return {
						count: 1,
						target: null,
						last: child as VirtualHTMLElement,
					};
				}
			}
		}
		if (hasHead) {
			for (let i = topChildren.length - 1; i >= 0; i--) {
				const child = topChildren[i];
				if (child.nodeType !== 1) continue;
				if ((child as VirtualHTMLElement).localName !== 'thead') continue;
				const kids = child._childNodes;
				for (let j = kids.length - 1; j >= 0; j--) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						return {
							count: 1,
							target: null,
							last: tr as VirtualHTMLElement,
						};
					}
				}
			}
		}
		return { count: 0, target: null, last: null };
	}

	private _locateRowWithSections(targetIdx: number): {
		count: number;
		target: VirtualHTMLElement | null;
		last: VirtualHTMLElement | null;
	} {
		const topChildren = this._childNodes;
		let count = 0;
		let target: VirtualHTMLElement | null = null;
		let last: VirtualHTMLElement | null = null;
		let hasFoot = false;
		// Phase 1: thead rows.
		for (let i = 0; i < topChildren.length; i++) {
			const child = topChildren[i];
			if (child.nodeType !== 1) continue;
			const tag = (child as VirtualHTMLElement).localName;
			if (tag === 'tfoot') {
				hasFoot = true;
				continue;
			}
			if (tag !== 'thead') continue;
			const kids = child._childNodes;
			for (let j = 0; j < kids.length; j++) {
				const tr = kids[j];
				if (
					tr.nodeType === 1 &&
					(tr as VirtualHTMLElement).localName === 'tr'
				) {
					const el = tr as VirtualHTMLElement;
					if (count === targetIdx) target = el;
					last = el;
					count++;
				}
			}
		}
		// Phase 2: tbody and direct tr rows.
		for (let i = 0; i < topChildren.length; i++) {
			const child = topChildren[i];
			if (child.nodeType !== 1) continue;
			const tag = (child as VirtualHTMLElement).localName;
			if (tag === 'tbody') {
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						const el = tr as VirtualHTMLElement;
						if (count === targetIdx) target = el;
						last = el;
						count++;
					}
				}
			} else if (tag === 'tr') {
				const el = child as VirtualHTMLElement;
				if (count === targetIdx) target = el;
				last = el;
				count++;
			}
		}
		// Phase 3: tfoot rows.
		if (hasFoot) {
			for (let i = 0; i < topChildren.length; i++) {
				const child = topChildren[i];
				if (child.nodeType !== 1) continue;
				if ((child as VirtualHTMLElement).localName !== 'tfoot') continue;
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						const el = tr as VirtualHTMLElement;
						if (count === targetIdx) target = el;
						last = el;
						count++;
					}
				}
			}
		}
		return { count, target, last };
	}

	private _locateRow(targetIdx: number): {
		count: number;
		target: VirtualHTMLElement | null;
		last: VirtualHTMLElement | null;
	} {
		if (targetIdx === -1) return this._locateRowLast();
		const topChildren = this._childNodes;
		let count = 0;
		let target: VirtualHTMLElement | null = null;
		let last: VirtualHTMLElement | null = null;
		let hasHeadOrFoot = false;
		for (let i = 0; i < topChildren.length; i++) {
			const child = topChildren[i];
			if (child.nodeType !== 1) continue;
			const tag = (child as VirtualHTMLElement).localName;
			if (tag === 'thead' || tag === 'tfoot') {
				hasHeadOrFoot = true;
				break;
			}
			if (tag === 'tbody') {
				const kids = child._childNodes;
				for (let j = 0; j < kids.length; j++) {
					const tr = kids[j];
					if (
						tr.nodeType === 1 &&
						(tr as VirtualHTMLElement).localName === 'tr'
					) {
						const el = tr as VirtualHTMLElement;
						if (count === targetIdx) target = el;
						last = el;
						count++;
					}
				}
			} else if (tag === 'tr') {
				const el = child as VirtualHTMLElement;
				if (count === targetIdx) target = el;
				last = el;
				count++;
			}
		}
		if (!hasHeadOrFoot) {
			return { count, target, last };
		}
		return this._locateRowWithSections(targetIdx);
	}

	insertRow(index = -1): VirtualHTMLElement {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < -1) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const { count, target, last } = this._locateRow(idx);
		if (idx > count) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const tr = createHtmlElementForTag(
			this.ownerDocument!,
			'tr',
		) as VirtualHTMLElement;
		if (count === 0) {
			const bodies = this.tBodies;
			const targetBody =
				bodies.length > 0 ? bodies[bodies.length - 1] : this.createTBody();
			targetBody.appendChild(tr);
			return tr;
		}
		if (idx === -1 || idx === count) {
			last!.parentNode!.appendChild(tr);
			return tr;
		}
		target!.parentNode!.insertBefore(tr, target!);
		return tr;
	}

	deleteRow(index: number): void {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < -1) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const { count, target, last } = this._locateRow(idx);
		const resolved = idx === -1 ? last : target;
		if (resolved === null || count === 0) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		resolved.parentNode?.removeChild(resolved);
	}
}

export class VirtualHTMLTableSectionElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTableSectionElement';
	}

	get rows(): VirtualHTMLTableRowElement[] {
		const out: VirtualHTMLTableRowElement[] = [];
		const children = this._childNodes;
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (
				child.nodeType === 1 &&
				(child as VirtualElement).localName === 'tr'
			) {
				out.push(child as VirtualHTMLTableRowElement);
			}
		}
		return out;
	}

	insertRow(index = -1): VirtualHTMLTableRowElement {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		const allRows = this.rows;
		if (!Number.isFinite(idx) || idx < -1 || idx > allRows.length) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const tr = createHtmlElementForTag(
			this.ownerDocument!,
			'tr',
		) as VirtualHTMLTableRowElement;
		if (idx === -1 || idx === allRows.length) {
			this.appendChild(tr);
		} else {
			this.insertBefore(tr, allRows[idx]);
		}
		return tr;
	}

	deleteRow(index: number): void {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		const allRows = this.rows;
		const resolved = idx === -1 ? allRows.length - 1 : idx;
		if (
			!Number.isFinite(resolved) ||
			resolved < 0 ||
			resolved >= allRows.length
		) {
			throw new DOMException(
				`Row index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		this.removeChild(allRows[resolved]);
	}
}

export class VirtualHTMLTableRowElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTableRowElement';
	}

	get rowIndex(): number {
		const parent = this.parentElement;
		if (!parent) return -1;
		const table =
			parent.localName === 'table'
				? parent
				: (parent.localName === 'thead' ||
							parent.localName === 'tbody' ||
							parent.localName === 'tfoot') &&
					  parent.parentElement?.localName === 'table'
					? parent.parentElement
					: null;
		if (!table) return -1;
		const rows = (table as VirtualHTMLTableElement).rows;
		if (!Array.isArray(rows)) return -1;
		return rows.indexOf(this);
	}

	get sectionRowIndex(): number {
		const parent = this.parentElement;
		if (!parent) return -1;
		const pTag = parent.localName;
		if (
			pTag !== 'table' &&
			pTag !== 'thead' &&
			pTag !== 'tbody' &&
			pTag !== 'tfoot'
		) {
			return -1;
		}
		let idx = 0;
		for (const child of parent.children) {
			if (child.localName === 'tr') {
				if (child === this) return idx;
				idx++;
			}
		}
		return -1;
	}

	get cells(): VirtualHTMLElement[] {
		const out: VirtualHTMLElement[] = [];
		const kids = this._childNodes;
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i];
			if (
				c.nodeType === 1 &&
				((c as VirtualElement).localName === 'td' ||
					(c as VirtualElement).localName === 'th')
			) {
				out.push(c as VirtualHTMLElement);
			}
		}
		return out;
	}

	private _cellAt(index: number): VirtualHTMLElement | null {
		let seen = 0;
		const kids = this._childNodes;
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i];
			if (
				c.nodeType === 1 &&
				((c as VirtualElement).localName === 'td' ||
					(c as VirtualElement).localName === 'th')
			) {
				if (seen === index) return c as VirtualHTMLElement;
				seen++;
			}
		}
		return null;
	}

	insertCell(index = -1): VirtualHTMLElement {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < -1) {
			throw new DOMException(
				`Cell index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		if (idx === -1) {
			const td = createHtmlElementForTag(
				this.ownerDocument!,
				'td',
			) as VirtualHTMLElement;
			this.appendChild(td);
			return td;
		}
		let seen = 0;
		let before: VirtualHTMLElement | null = null;
		const kids = this._childNodes;
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i];
			if (
				c.nodeType === 1 &&
				((c as VirtualElement).localName === 'td' ||
					(c as VirtualElement).localName === 'th')
			) {
				if (seen === idx) {
					before = c as VirtualHTMLElement;
					break;
				}
				seen++;
			}
		}
		if (before === null && idx > seen) {
			throw new DOMException(
				`Cell index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const td = createHtmlElementForTag(
			this.ownerDocument!,
			'td',
		) as VirtualHTMLElement;
		if (before === null) {
			this.appendChild(td);
			return td;
		}
		this.insertBefore(td, before);
		return td;
	}

	deleteCell(index: number): void {
		const raw = Number(index);
		const idx = Number.isFinite(raw) ? Math.trunc(raw) : NaN;
		if (!Number.isFinite(idx) || idx < -1) {
			throw new DOMException(
				`Cell index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		if (idx === -1) {
			const kids = this._childNodes;
			for (let i = kids.length - 1; i >= 0; i--) {
				const c = kids[i];
				if (
					c.nodeType === 1 &&
					((c as VirtualElement).localName === 'td' ||
						(c as VirtualElement).localName === 'th')
				) {
					this.removeChild(c);
					return;
				}
			}
			throw new DOMException(
				`Cell index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		const target = this._cellAt(idx);
		if (!target) {
			throw new DOMException(
				`Cell index ${raw} out of bounds`,
				'IndexSizeError',
			);
		}
		this.removeChild(target);
	}
}

export class VirtualHTMLTableCellElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTableCellElement';
	}

	get cellIndex(): number {
		const parent = this.parentElement;
		if (!parent || parent.localName !== 'tr') return -1;
		let idx = 0;
		for (const child of parent.children) {
			if (child.localName === 'td' || child.localName === 'th') {
				if (child === this) return idx;
				idx++;
			}
		}
		return -1;
	}

	get colSpan(): number {
		const n = parseNonNegativeInt(this.getAttribute('colspan'), 1);
		if (n === 0) return 1;
		return n > 1000 ? 1000 : n;
	}

	set colSpan(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
		this.setAttribute('colspan', String(n > 1000 ? 1000 : n));
	}

	get rowSpan(): number {
		const n = parseNonNegativeInt(this.getAttribute('rowspan'), 1);
		return n > 65534 ? 65534 : n;
	}

	set rowSpan(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 0;
		this.setAttribute('rowspan', String(n > 65534 ? 65534 : n));
	}

	get scope(): string {
		const attr = this.getAttribute('scope');
		if (!attr) return '';
		switch (attr.length) {
			case 3: {
				if (attr === 'row' || attr === 'col') return attr;
				const low = attr.toLowerCase();
				return low === 'row' || low === 'col' ? low : '';
			}
			case 8: {
				if (attr === 'rowgroup' || attr === 'colgroup') return attr;
				const low = attr.toLowerCase();
				return low === 'rowgroup' || low === 'colgroup' ? low : '';
			}
			default:
				return '';
		}
	}

	set scope(value: string) {
		this.setAttribute('scope', String(value));
	}

	get headers(): string {
		return this.getAttribute('headers') ?? '';
	}

	set headers(value: string) {
		this.setAttribute('headers', String(value));
	}
}

export class VirtualHTMLTableColElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTableColElement';
	}

	get span(): number {
		const n = parseNonNegativeInt(this.getAttribute('span'), 1);
		if (n === 0) return 1;
		return n > 1000 ? 1000 : n;
	}

	set span(value: number) {
		const raw = Number(value);
		const n = Number.isFinite(raw) && raw >= 1 ? Math.trunc(raw) : 1;
		this.setAttribute('span', String(n > 1000 ? 1000 : n));
	}
}

export class VirtualHTMLDialogElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLDialogElement';
	}
	private _isModal = false;
	returnValue = '';

	/** @internal */
	get _isModalOpen(): boolean {
		if (this._isModal && !this.isConnected) {
			this._clearModalState();
		}
		return this._isModal && this.open;
	}

	private _clearModalState(): void {
		const wasModal = this._isModal;
		this._isModal = false;
		const doc = this._ownerDocument ?? this.ownerDocument;
		if (doc) {
			unregisterOpenModalDialog(doc, this);
			if (wasModal) {
				docDialogModalHooks.get(doc)?.(this, false);
			}
		}
	}

	get open(): boolean {
		return this.hasAttribute('open');
	}

	set open(value: boolean) {
		const next = Boolean(value);
		setBooleanAttribute(this, 'open', next);
		if (!next) {
			this._clearModalState();
		}
	}

	override removeAttribute(name: string): void {
		const raw = String(name);
		super.removeAttribute(raw);
		if (raw.length === 4 && (raw === 'open' || raw.toLowerCase() === 'open')) {
			this._clearModalState();
		}
	}

	show(): void {
		if (this.open) {
			if (this._isModal && this.isConnected) {
				throw new DOMException(
					'The dialog is already open as a modal dialog, and therefore cannot be opened non-modally.',
					'InvalidStateError',
				);
			}
			this._clearModalState();
			return;
		}
		this._isModal = false;
		this.setAttribute('open', '');
	}

	showModal(): void {
		if (!this.isConnected) {
			throw new DOMException(
				"Failed to execute 'showModal' on 'HTMLDialogElement': The element is not in a Document.",
				'InvalidStateError',
			);
		}
		if (this.open) {
			if (this._isModal && this.isConnected) return;
			throw new DOMException(
				'The element already has an open attribute, and therefore cannot be opened modally.',
				'InvalidStateError',
			);
		}
		this._isModal = true;
		this.setAttribute('open', '');
		const doc = this._ownerDocument ?? this.ownerDocument;
		if (doc) {
			registerOpenModalDialog(doc, this);
			docDialogModalHooks.get(doc)?.(this, true);
		}
	}

	close(returnValue?: string): void {
		if (!this.open) return;
		this.removeAttribute('open');
		this._clearModalState();
		if (returnValue !== undefined) {
			this.returnValue = String(returnValue);
		}
		this.dispatchEvent(
			new VirtualEvent('close', { bubbles: false, cancelable: false }),
		);
	}

	requestClose(returnValue?: string): void {
		if (!this.open) return;
		const cancelEv = new VirtualEvent('cancel', {
			bubbles: false,
			cancelable: true,
		});
		if (this.dispatchEvent(cancelEv)) {
			this.close(returnValue);
		}
	}
}

export class VirtualHTMLDetailsElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLDetailsElement';
	}
	private _handleOpenTransition(prev: boolean, next: boolean): void {
		if (prev === next) return;
		if (next) {
			this._closeNamedGroupSiblings();
		}
		this.dispatchEvent(
			new VirtualToggleEvent('toggle', {
				bubbles: false,
				cancelable: false,
				oldState: prev ? 'open' : 'closed',
				newState: next ? 'open' : 'closed',
			}),
		);
	}

	get open(): boolean {
		return this.hasAttribute('open');
	}

	set open(value: boolean) {
		const next = Boolean(value);
		const prev = this.hasAttribute('open');
		setBooleanAttribute(this, 'open', next);
		this._handleOpenTransition(prev, next);
	}

	override setAttribute(name: string, value: string): void {
		const raw = String(name);
		const isOpen =
			raw.length === 4 && (raw === 'open' || raw.toLowerCase() === 'open');
		const prev = isOpen ? this.hasAttribute('open') : false;
		super.setAttribute(raw, value);
		if (isOpen) {
			this._handleOpenTransition(prev, true);
		}
	}

	override removeAttribute(name: string): void {
		const raw = String(name);
		const isOpen =
			raw.length === 4 && (raw === 'open' || raw.toLowerCase() === 'open');
		const prev = isOpen ? this.hasAttribute('open') : false;
		super.removeAttribute(raw);
		if (isOpen) {
			this._handleOpenTransition(prev, false);
		}
	}

	private _closeNamedGroupSiblings(): void {
		const groupName = this.name;
		if (!groupName) return;
		const root = this.getRootNode();
		if (!(root instanceof VirtualNode)) return;
		visitElements(root, (el) => {
			if (
				el !== this &&
				el.localName === 'details' &&
				el.getAttribute('name') === groupName &&
				el.hasAttribute('open')
			) {
				const detailsEl = el as unknown as { open?: boolean };
				if (typeof detailsEl.open === 'boolean') {
					detailsEl.open = false;
				} else {
					el.removeAttribute('open');
				}
			}
		});
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}
}

export interface VirtualAssignedNodesOptions {
	flatten?: boolean;
}

export class VirtualHTMLSlotElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLSlotElement';
	}
	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	/** @internal */
	_hasManualAssignedNode(node: VirtualNode): boolean {
		const manual = slotManualNodes.get(this);
		return manual ? manual.includes(node) : false;
	}

	assign(...nodes: VirtualNode[]): void {
		const root = this.getRootNode();
		if (root instanceof VirtualShadowRoot) {
			if (root.slotAssignment !== 'manual') {
				throw new DOMException(
					'Cannot call assign() on a slot in a shadow root with slotAssignment !== "manual".',
					'NotAllowedError',
				);
			}
			for (const n of nodes) {
				if (n instanceof VirtualNode && n.parentNode !== root.host) {
					throw new DOMException(
						'Cannot assign a node that is not a child of the shadow host.',
						'NotAllowedError',
					);
				}
			}
		}
		const prev = slotManualNodes.get(this) ?? [];
		const next: VirtualNode[] = [];
		const seen = new Set<VirtualNode>();
		for (const n of nodes) {
			if (
				n instanceof VirtualNode &&
				(n.nodeType === 1 || n.nodeType === 3) &&
				!seen.has(n)
			) {
				seen.add(n);
				next.push(n);
			}
		}
		for (const oldNode of prev) {
			if (!seen.has(oldNode) && nodeManualSlot.get(oldNode) === this) {
				nodeManualSlot.delete(oldNode);
			}
		}
		const affectedOldSlots = new Set<VirtualHTMLSlotElement>();
		for (const n of next) {
			const oldSlot = nodeManualSlot.get(n);
			if (oldSlot !== undefined && oldSlot !== this) {
				const oldList = slotManualNodes.get(oldSlot);
				if (oldList) {
					const idx = oldList.indexOf(n);
					if (idx !== -1) {
						oldList.splice(idx, 1);
						affectedOldSlots.add(oldSlot);
					}
				}
			}
			nodeManualSlot.set(n, this);
		}
		slotManualNodes.set(this, next);
		for (const oldSlot of affectedOldSlots) {
			scheduleSlotChangeEvent(oldSlot);
		}
		const changed =
			prev.length !== next.length || prev.some((v, i) => v !== next[i]);
		if (changed) {
			scheduleSlotChangeEvent(this);
		}
	}

	private findMatchingSlottables(elementsOnly = false): VirtualNode[] {
		const root = this.getRootNode();
		const inShadow = root instanceof VirtualShadowRoot;
		const manual = slotManualNodes.get(this);
		if (manual !== undefined) {
			if (inShadow) {
				const host = root.host;
				return manual.filter((n) => n.parentNode === host);
			}
			return manual.slice();
		}
		if (inShadow && root.slotAssignment === 'manual') {
			return [];
		}
		const host = inShadow ? root.host : this.parentElement;
		if (!host) return [];
		const slotName = this.name;
		if (inShadow) {
			// Only the first <slot> with this name in tree order receives automatic matches.
			let shadowed = false;
			visitElements(root, (el) => {
				if (el === this) return false;
				if (
					el.localName === 'slot' &&
					(el.getAttribute('name') ?? '') === slotName
				) {
					shadowed = true;
					return false;
				}
			});
			if (shadowed) return [];
		}
		const matched: VirtualNode[] = [];
		for (const child of host.childNodes) {
			if (child === this) continue;
			if (child instanceof VirtualElement) {
				const attr = child.getAttribute('slot') ?? '';
				if (
					attr === slotName &&
					(inShadow ||
						!(
							child instanceof VirtualHTMLSlotElement ||
							child.localName === 'slot'
						))
				) {
					matched.push(child);
				}
			} else if (!elementsOnly && slotName === '' && child.nodeType === 3) {
				matched.push(child);
			}
		}
		return matched;
	}

	assignedNodes(options?: VirtualAssignedNodesOptions): VirtualNode[] {
		if (!options?.flatten) return this.findMatchingSlottables(false);
		return this.assignedNodesInternal(true, null, false);
	}

	private assignedNodesInternal(
		flatten: boolean,
		visited: Set<VirtualNode> | null,
		elementsOnly = false,
	): VirtualNode[] {
		if (visited !== null) {
			if (visited.has(this)) return [];
			visited.add(this);
		}
		const direct = this.findMatchingSlottables(flatten ? false : elementsOnly);
		if (!flatten) return direct;

		const source = direct.length > 0 ? direct : this.childNodes;
		const out: VirtualNode[] = [];
		for (const node of source) {
			if (
				node instanceof VirtualHTMLSlotElement ||
				(node instanceof VirtualElement && node.localName === 'slot')
			) {
				if (visited === null) {
					visited = new Set<VirtualNode>();
					visited.add(this);
				}
				if (visited.has(node)) continue;
				const sub =
					node instanceof VirtualHTMLSlotElement
						? node.assignedNodesInternal(true, visited, elementsOnly)
						: (node as VirtualHTMLSlotElement).assignedNodes?.({
								flatten: true,
							});
				if (sub) {
					for (let j = 0; j < sub.length; j++) {
						const item = sub[j];
						if (!elementsOnly || item instanceof VirtualElement) out.push(item);
					}
				} else if (!elementsOnly || node instanceof VirtualElement) {
					out.push(node);
				}
			} else if (!elementsOnly || node instanceof VirtualElement) {
				out.push(node);
			}
		}
		return out;
	}

	assignedElements(options?: VirtualAssignedNodesOptions): VirtualElement[] {
		if (!options?.flatten) {
			return this.findMatchingSlottables(true) as VirtualElement[];
		}
		return this.assignedNodesInternal(true, null, true) as VirtualElement[];
	}
}

export class VirtualSVGElement extends VirtualElement {
	get [Symbol.toStringTag](): string {
		return 'SVGElement';
	}
	constructor(
		ownerDocument: VirtualDocument,
		nodeId: number,
		tagName: string,
		namespaceURI: string | null = 'http://www.w3.org/2000/svg',
	) {
		super(ownerDocument, nodeId, tagName, namespaceURI);
	}

	get tabIndex(): number {
		const raw = this.getAttribute('tabindex');
		if (raw !== null) {
			const parsed = Number.parseInt(raw, 10);
			if (Number.isFinite(parsed)) return parsed;
		}
		return -1;
	}

	set tabIndex(value: number) {
		const n = Number(value);
		this.setAttribute(
			'tabindex',
			String(Number.isFinite(n) ? Math.trunc(n) : 0),
		);
	}

	get nonce(): string {
		return this.getAttribute('nonce') ?? '';
	}

	set nonce(value: string) {
		this.setAttribute('nonce', String(value));
	}

	get autofocus(): boolean {
		return this.hasAttribute('autofocus');
	}

	set autofocus(value: boolean) {
		setBooleanAttribute(this, 'autofocus', Boolean(value));
	}

	get ownerSVGElement(): VirtualSVGElement | null {
		let cur: VirtualElement | null = this.parentElement;
		while (cur) {
			if (cur instanceof VirtualSVGElement && cur.localName === 'svg') {
				return cur;
			}
			cur = cur.parentElement;
		}
		return null;
	}

	get viewportElement(): VirtualSVGElement | null {
		return this.ownerSVGElement;
	}

	focus(): void {
		if (isElementUnfocusable(this)) return;
		const doc = this.ownerDocument;
		let prev: VirtualElement | null = null;
		if (doc) {
			prev = docActiveElements.get(doc) ?? doc._vdomActiveElement ?? null;
			if (prev === this) return;
			docActiveElements.set(doc, this);
			doc._vdomActiveElement = this;
			if (!doc._suppressHostFocusSync && this.nodeId > 0) {
				doc._onFocusChange?.(this.nodeId, true);
			}
			if (prev) {
				prev.dispatchEvent(
					new VirtualFocusEvent('blur', {
						bubbles: false,
						cancelable: false,
						composed: true,
						relatedTarget: this,
					}),
				);
				prev.dispatchEvent(
					new VirtualFocusEvent('focusout', {
						bubbles: true,
						cancelable: false,
						composed: true,
						relatedTarget: this,
					}),
				);
			}
		}
		this.dispatchEvent(
			new VirtualFocusEvent('focus', {
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: prev,
			}),
		);
		this.dispatchEvent(
			new VirtualFocusEvent('focusin', {
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: prev,
			}),
		);
	}

	blur(): void {
		const doc = this.ownerDocument;
		if (doc) {
			const prev = docActiveElements.get(doc) ?? doc._vdomActiveElement ?? null;
			if (prev !== this) return;
			docActiveElements.set(doc, null);
			if (doc._vdomActiveElement === this) doc._vdomActiveElement = null;
			if (!doc._suppressHostFocusSync && this.nodeId > 0) {
				doc._onFocusChange?.(this.nodeId, false);
			}
		}
		this.dispatchEvent(
			new VirtualFocusEvent('blur', {
				bubbles: false,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			}),
		);
		this.dispatchEvent(
			new VirtualFocusEvent('focusout', {
				bubbles: true,
				cancelable: false,
				composed: true,
				relatedTarget: null,
			}),
		);
	}

	override cloneNode(deep = false): VirtualElement {
		const ownerDoc = this._getOwningDocument()!;
		if (ownerDoc._onElementCreated) {
			return VirtualElement.prototype.cloneNode.call(this, deep);
		}
		const clone = createHtmlElementForTag(ownerDoc, this.localName);
		for (const [k, v] of this._attrMap) {
			clone.setAttribute(k, v);
		}
		if (deep) {
			cloneClonableShadowRoot(this, clone);
			for (const child of this.childNodes) {
				clone.appendChild(child.cloneNode(true));
			}
		}
		return clone;
	}
}

export const SVG_TAGS = new Set([
	'svg',
	'path',
	'circle',
	'rect',
	'line',
	'polyline',
	'polygon',
	'ellipse',
	'g',
	'defs',
	'use',
	'symbol',
	'text',
	'tspan',
	'lineargradient',
	'radialgradient',
	'stop',
	'clippath',
	'mask',
	'pattern',
	'filter',
	'foreignobject',
]);

export class VirtualHTMLMetaElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLMetaElement';
	}
	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(v: string) {
		this.setAttribute('name', String(v));
	}

	get httpEquiv(): string {
		return this.getAttribute('http-equiv') ?? '';
	}

	set httpEquiv(v: string) {
		this.setAttribute('http-equiv', String(v));
	}

	get media(): string {
		return this.getAttribute('media') ?? '';
	}

	set media(v: string) {
		this.setAttribute('media', String(v));
	}

	get scheme(): string {
		return this.getAttribute('scheme') ?? '';
	}

	set scheme(v: string) {
		this.setAttribute('scheme', String(v));
	}
}

// VirtualElement declares a readonly `content: VirtualDocumentFragment | undefined`
// field for <template>, so defining `content` on the prototype avoids TS2416/TS2611
// while still exposing the reflected string getter/setter on HTMLMetaElement.prototype.
Object.defineProperty(VirtualHTMLMetaElement.prototype, 'content', {
	configurable: true,
	enumerable: true,
	get(this: VirtualHTMLMetaElement): string {
		return this.getAttribute('content') ?? '';
	},
	set(this: VirtualHTMLMetaElement, v: string): void {
		this.setAttribute('content', String(v));
	},
});

export class VirtualHTMLProgressElement extends VirtualHTMLElement {
	get max(): number {
		const raw = this.getAttribute('max');
		if (raw === null) return 1;
		const parsed = Number.parseFloat(raw);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
	}

	set max(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next) || next <= 0) return;
		this.setAttribute('max', String(next));
	}

	get position(): number {
		const raw = this.getAttribute('value');
		if (raw === null) return -1;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed)) return -1;
		const maxVal = this.max;
		const clamped = parsed < 0 ? 0 : parsed > maxVal ? maxVal : parsed;
		return clamped / maxVal;
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}
}

// VirtualHTMLElement declares `value: string`, so defining `value` on the
// prototype exposes the numeric HTMLProgressElement getter/setter without TS2416.
Object.defineProperty(VirtualHTMLProgressElement.prototype, 'value', {
	configurable: true,
	enumerable: true,
	get(this: VirtualHTMLProgressElement): number {
		const raw = this.getAttribute('value');
		if (raw === null) return 0;
		const parsed = Number.parseFloat(raw);
		if (!Number.isFinite(parsed) || parsed < 0) return 0;
		const maxVal = this.max;
		return parsed > maxVal ? maxVal : parsed;
	},
	set(this: VirtualHTMLProgressElement, val: number): void {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		const clamped = next < 0 ? 0 : next;
		this.setAttribute('value', String(clamped));
	},
});

export class VirtualHTMLMeterElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLMeterElement';
	}

	private readFloatAttr(name: string): number | null {
		const raw = this.getAttribute(name);
		if (raw === null) return null;
		const parsed = Number.parseFloat(raw);
		return Number.isFinite(parsed) ? parsed : null;
	}

	get min(): number {
		return this.readFloatAttr('min') ?? 0;
	}

	set min(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('min', String(next));
	}

	get max(): number {
		const minVal = this.min;
		const parsed = this.readFloatAttr('max');
		if (parsed === null) return minVal > 1 ? minVal : 1;
		return parsed < minVal ? minVal : parsed;
	}

	set max(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('max', String(next));
	}

	get low(): number {
		const minVal = this.min;
		const maxVal = this.max;
		const parsed = this.readFloatAttr('low');
		if (parsed === null) return minVal;
		return parsed < minVal ? minVal : parsed > maxVal ? maxVal : parsed;
	}

	set low(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('low', String(next));
	}

	get high(): number {
		const minVal = this.min;
		const maxVal = this.max;
		const parsed = this.readFloatAttr('high');
		if (parsed === null) return maxVal;
		const clamped =
			parsed < minVal ? minVal : parsed > maxVal ? maxVal : parsed;
		const lowVal = this.low;
		return clamped < lowVal ? lowVal : clamped;
	}

	set high(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('high', String(next));
	}

	get optimum(): number {
		const minVal = this.min;
		const maxVal = this.max;
		const parsed = this.readFloatAttr('optimum');
		if (parsed === null) return (minVal + maxVal) / 2;
		return parsed < minVal ? minVal : parsed > maxVal ? maxVal : parsed;
	}

	set optimum(val: number) {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('optimum', String(next));
	}

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}
}

// VirtualHTMLElement declares `value: string`, so defining `value` on the
// prototype exposes the numeric HTMLMeterElement getter/setter without TS2416.
Object.defineProperty(VirtualHTMLMeterElement.prototype, 'value', {
	configurable: true,
	enumerable: true,
	get(this: VirtualHTMLMeterElement): number {
		const minVal = this.min;
		const maxVal = this.max;
		const raw = this.getAttribute('value');
		const parsed = raw === null ? NaN : Number.parseFloat(raw);
		const candidate = Number.isFinite(parsed) ? parsed : 0;
		return candidate < minVal
			? minVal
			: candidate > maxVal
				? maxVal
				: candidate;
	},
	set(this: VirtualHTMLMeterElement, val: number): void {
		const next = Number(val);
		if (!Number.isFinite(next)) return;
		this.setAttribute('value', String(next));
	},
});

const isLabelableTag = (tag: string): boolean =>
	tag === 'button' ||
	tag === 'input' ||
	tag === 'meter' ||
	tag === 'output' ||
	tag === 'progress' ||
	tag === 'select' ||
	tag === 'textarea';

function isLabelableElement(node: VirtualNode): node is VirtualHTMLElement {
	if (node.nodeType !== 1) return false;
	const el = node as VirtualHTMLElement;
	const rawTag = el.localName;
	let tag = rawTag;
	if (!isLabelableTag(rawTag)) {
		const low = rawTag.toLowerCase();
		if (low === rawTag || !isLabelableTag(low)) return false;
		tag = low;
	}
	if (tag === 'input') {
		const typeAttr = el.getAttribute('type');
		if (
			typeAttr !== null &&
			typeAttr.length === 6 &&
			(typeAttr === 'hidden' || typeAttr.toLowerCase() === 'hidden')
		) {
			return false;
		}
	}
	return true;
}

function findFirstLabelableDescendant(
	root: VirtualNode,
): VirtualHTMLElement | null {
	let child = root.firstChild;
	while (child) {
		if (isLabelableElement(child)) return child;
		const nested = findFirstLabelableDescendant(child);
		if (nested) return nested;
		child = child.nextSibling;
	}
	return null;
}

function findElementByIdInTree(
	root: VirtualNode,
	id: string,
): VirtualHTMLElement | null {
	if (root.nodeType === 1) {
		const el = root as VirtualHTMLElement;
		if (el.getAttribute('id') === id) return el;
	}
	let child = root.firstChild;
	while (child) {
		const hit = findElementByIdInTree(child, id);
		if (hit) return hit;
		child = child.nextSibling;
	}
	return null;
}

function resolveLabelControl(
	label: VirtualHTMLLabelElement,
): VirtualHTMLElement | null {
	const forId = label.getAttribute('for');
	if (forId !== null) {
		if (!forId) return null;
		const target = findElementByIdInTree(getTreeRoot(label), forId);
		return target && isLabelableElement(target) ? target : null;
	}
	return findFirstLabelableDescendant(label);
}

function collectLabelsForTarget(
	node: VirtualNode,
	target: VirtualHTMLElement,
	targetId: string,
	out: VirtualHTMLElement[],
	isFirstWithId: () => boolean,
): void {
	if (node.nodeType === 1) {
		const el = node as VirtualHTMLElement;
		const ln = el.localName;
		if (ln.length === 5 && (ln === 'label' || ln.toLowerCase() === 'label')) {
			const forId = el.getAttribute('for');
			if (forId !== null) {
				if (forId && forId === targetId && isFirstWithId()) {
					out.push(el);
				}
			} else if (findFirstLabelableDescendant(el) === target) {
				out.push(el);
			}
		}
	}
	let child = node.firstChild;
	while (child) {
		collectLabelsForTarget(child, target, targetId, out, isFirstWithId);
		child = child.nextSibling;
	}
}

function findLabelsForElement(el: VirtualHTMLElement): VirtualHTMLElement[] {
	if (!isLabelableElement(el)) return [];
	const root = getTreeRoot(el);
	const targetId = el.getAttribute('id') || '';
	let idState: 0 | 1 | 2 = 0;
	const isFirstWithId = (): boolean => {
		if (idState === 0) {
			idState = findElementByIdInTree(root, targetId) === el ? 1 : 2;
		}
		return idState === 1;
	};
	const out: VirtualHTMLElement[] = [];
	collectLabelsForTarget(root, el, targetId, out, isFirstWithId);
	return out;
}

export class VirtualHTMLLabelElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLLabelElement';
	}

	get htmlFor(): string {
		return this.getAttribute('for') ?? '';
	}

	set htmlFor(value: string) {
		this.setAttribute('for', String(value));
	}

	get control(): VirtualHTMLElement | null {
		return resolveLabelControl(this);
	}

	get form(): VirtualHTMLFormElement | null {
		const ctrl = this.control as {
			form?: VirtualHTMLFormElement | null;
		} | null;
		return ctrl?.form ?? null;
	}

	override click(): void {
		if (this.inert) return;
		const ev = new VirtualMouseEvent('click', {
			bubbles: true,
			cancelable: true,
			composed: true,
		});
		if (!this.dispatchEvent(ev)) return;
		const ctrl = this.control;
		if (!ctrl || ctrl.inert || isFormControlDisabled(ctrl)) return;
		if (ev.target instanceof VirtualNode && ctrl.contains(ev.target)) return;
		ctrl.click();
	}
}

export class VirtualHTMLOListElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLOListElement';
	}

	get reversed(): boolean {
		return this.hasAttribute('reversed');
	}

	set reversed(value: boolean) {
		setBooleanAttribute(this, 'reversed', Boolean(value));
	}

	get start(): number {
		const raw = this.getAttribute('start');
		if (raw !== null) {
			const parsed = Number.parseInt(raw, 10);
			if (Number.isFinite(parsed)) return parsed;
		}
		if (this.reversed) {
			let count = 0;
			for (const child of this.childNodes) {
				if (
					child instanceof VirtualElement &&
					child.localName.length === 2 &&
					(child.localName === 'li' || child.localName.toLowerCase() === 'li')
				) {
					count++;
				}
			}
			return count;
		}
		return 1;
	}

	set start(value: number) {
		const n = Number(value);
		this.setAttribute('start', String(Number.isFinite(n) ? Math.trunc(n) : 0));
	}

	get type(): string {
		return this.getAttribute('type') ?? '';
	}

	set type(value: string) {
		this.setAttribute('type', String(value));
	}
}

export class VirtualHTMLAreaElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLAreaElement';
	}

	get href(): string {
		const raw = this.getAttribute('href');
		if (raw === null) return '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set href(value: string) {
		this.setAttribute('href', String(value));
	}

	private getParsedUrl(): URL | null {
		return parseUrlOrNull(this.ownerDocument, this.getAttribute('href'));
	}

	private mutateUrl(mutator: (url: URL) => void): void {
		const url = this.getParsedUrl();
		if (!url) return;
		try {
			mutator(url);
			this.setAttribute('href', url.href);
		} catch {
			// Invalid URL part assignments are ignored per HTMLHyperlinkElementUtils.
		}
	}

	get protocol(): string {
		return this.getParsedUrl()?.protocol ?? ':';
	}

	set protocol(value: string) {
		this.mutateUrl((u) => {
			u.protocol = String(value);
		});
	}

	get host(): string {
		return this.getParsedUrl()?.host ?? '';
	}

	set host(value: string) {
		this.mutateUrl((u) => {
			u.host = String(value);
		});
	}

	get hostname(): string {
		return this.getParsedUrl()?.hostname ?? '';
	}

	set hostname(value: string) {
		this.mutateUrl((u) => {
			u.hostname = String(value);
		});
	}

	get port(): string {
		return this.getParsedUrl()?.port ?? '';
	}

	set port(value: string) {
		this.mutateUrl((u) => {
			u.port = String(value);
		});
	}

	get pathname(): string {
		return this.getParsedUrl()?.pathname ?? '';
	}

	set pathname(value: string) {
		this.mutateUrl((u) => {
			u.pathname = String(value);
		});
	}

	get search(): string {
		return this.getParsedUrl()?.search ?? '';
	}

	set search(value: string) {
		this.mutateUrl((u) => {
			u.search = String(value);
		});
	}

	get hash(): string {
		return this.getParsedUrl()?.hash ?? '';
	}

	set hash(value: string) {
		this.mutateUrl((u) => {
			u.hash = String(value);
		});
	}

	get origin(): string {
		return this.getParsedUrl()?.origin ?? '';
	}

	get username(): string {
		return this.getParsedUrl()?.username ?? '';
	}

	set username(value: string) {
		this.mutateUrl((u) => {
			u.username = String(value);
		});
	}

	get password(): string {
		return this.getParsedUrl()?.password ?? '';
	}

	set password(value: string) {
		this.mutateUrl((u) => {
			u.password = String(value);
		});
	}
}

export class VirtualHTMLFieldSetElement extends VirtualHTMLElement {
	private _customValidity = '';
	private _validity: VirtualValidityState | null = null;

	override get type(): string {
		return 'fieldset';
	}

	get willValidate(): boolean {
		return false;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => emptyValidityFlags());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return this._customValidity;
	}

	checkValidity(): boolean {
		return true;
	}

	reportValidity(): boolean {
		return true;
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	get disabled(): boolean {
		return this.hasAttribute('disabled');
	}

	set disabled(value: boolean) {
		if (value) this.setAttribute('disabled', '');
		else this.removeAttribute('disabled');
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	override get elements(): VirtualHTMLFormControlsCollection {
		return new VirtualHTMLFormControlsCollection(() => {
			const out: VirtualElement[] = [];
			const stack: VirtualElement[] = [];
			for (let i = this.childNodes.length - 1; i >= 0; i--) {
				const child = this.childNodes[i];
				if (child instanceof VirtualElement) stack.push(child);
			}
			while (stack.length > 0) {
				const cur = stack.pop()!;
				if (isFormListedTag(cur.localName)) out.push(cur);
				for (let i = cur.childNodes.length - 1; i >= 0; i--) {
					const child = cur.childNodes[i];
					if (child instanceof VirtualElement) stack.push(child);
				}
			}
			return out;
		});
	}

	get [Symbol.toStringTag](): string {
		return 'HTMLFieldSetElement';
	}
}

export class VirtualHTMLOutputElement extends VirtualHTMLElement {
	override get type(): string {
		return 'output';
	}
	private _dirtyValue = false;
	private _defaultValue = '';
	private _htmlForList: VirtualAttributeTokenList | null = null;
	private _customValidity = '';
	private _validity: VirtualValidityState | null = null;

	get labels(): VirtualHTMLElement[] {
		return findLabelsForElement(this);
	}

	get form(): VirtualHTMLFormElement | null {
		return resolveFormOwner(this);
	}

	get name(): string {
		return this.getAttribute('name') ?? '';
	}

	set name(value: string) {
		this.setAttribute('name', String(value));
	}

	get htmlFor(): VirtualAttributeTokenList {
		if (!this._htmlForList) {
			this._htmlForList = new VirtualAttributeTokenList(this, 'for');
		}
		return this._htmlForList;
	}

	set htmlFor(value: string | VirtualAttributeTokenList) {
		this.setAttribute('for', String(value));
	}

	get defaultValue(): string {
		return this._dirtyValue ? this._defaultValue : (this.textContent ?? '');
	}

	set defaultValue(value: string) {
		const s = String(value);
		this._defaultValue = s;
		if (!this._dirtyValue) {
			this.textContent = s;
		}
	}

	get value(): string {
		return this.textContent ?? '';
	}

	set value(val: string) {
		if (!this._dirtyValue) {
			this._defaultValue = this.textContent ?? '';
			this._dirtyValue = true;
		}
		this.textContent = String(val);
	}

	get willValidate(): boolean {
		return false;
	}

	get validity(): VirtualValidityState {
		if (!this._validity) {
			this._validity = new VirtualValidityState(() => emptyValidityFlags());
		}
		return this._validity;
	}

	get validationMessage(): string {
		return this._customValidity;
	}

	checkValidity(): boolean {
		return true;
	}

	reportValidity(): boolean {
		return true;
	}

	setCustomValidity(message: string): void {
		this._customValidity = String(message);
	}

	_reset(): void {
		const def = this.defaultValue;
		this._dirtyValue = false;
		this.textContent = def;
	}

	get [Symbol.toStringTag](): string {
		return 'HTMLOutputElement';
	}
}

export class VirtualHTMLBaseElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLBaseElement';
	}

	get href(): string {
		const raw = this.getAttribute('href');
		if (raw === null) return this.ownerDocument?.url ?? '';
		return resolveDocumentUrl(this.ownerDocument, raw);
	}

	set href(value: string) {
		this.setAttribute('href', String(value));
	}

	get target(): string {
		return this.getAttribute('target') ?? '';
	}

	set target(value: string) {
		this.setAttribute('target', String(value));
	}
}

export class VirtualHTMLTitleElement extends VirtualHTMLElement {
	get [Symbol.toStringTag](): string {
		return 'HTMLTitleElement';
	}

	get text(): string {
		return this.textContent ?? '';
	}

	set text(value: string) {
		this.textContent =
			value === null || value === undefined ? '' : String(value);
	}
}

export function createHtmlElementForTag(
	doc: VirtualDocument,
	tagName: string,
	nodeId?: number,
): VirtualHTMLElement | VirtualSVGElement {
	const id = nodeId ?? doc._allocateNodeId();
	switch (tagName) {
		case 'div':
		case 'span':
		case 'p':
		case 'li':
		case 'ul':
		case 'h1':
		case 'h2':
		case 'h3':
		case 'h4':
		case 'h5':
		case 'h6':
		case 'section':
		case 'article':
		case 'header':
		case 'footer':
		case 'nav':
		case 'main':
		case 'aside':
		case 'br':
		case 'hr':
		case 'i':
		case 'b':
		case 'em':
		case 'strong':
			return new VirtualHTMLElement(doc, id, tagName);
		case 'a':
			return new VirtualHTMLAnchorElement(doc, id, tagName);
		case 'input':
			return new VirtualHTMLInputElement(doc, id, tagName);
		case 'button':
			return new VirtualHTMLButtonElement(doc, id, tagName);
		case 'img':
			return new VirtualHTMLImageElement(doc, id, tagName);
		case 'script':
			return new VirtualHTMLScriptElement(doc, id, tagName);
		case 'link':
			return new VirtualHTMLLinkElement(doc, id, tagName);
		case 'meta':
			return new VirtualHTMLMetaElement(doc, id, tagName);
		case 'form':
			return new VirtualHTMLFormElement(doc, id, tagName);
		case 'style':
			return new VirtualHTMLStyleElement(doc, id, tagName);
		case 'iframe':
			return new VirtualHTMLIFrameElement(doc, id, tagName);
		case 'svg':
		case 'path':
		case 'g':
		case 'circle':
		case 'rect':
		case 'line':
			return new VirtualSVGElement(doc, id, tagName);
		default:
			break;
	}
	const lower = tagName.toLowerCase();

	switch (lower) {
		case 'title':
			return new VirtualHTMLTitleElement(doc, id, lower);
		case 'base':
			return new VirtualHTMLBaseElement(doc, id, lower);
		case 'a':
			return new VirtualHTMLAnchorElement(doc, id, lower);
		case 'area':
			return new VirtualHTMLAreaElement(doc, id, lower);
		case 'ol':
			return new VirtualHTMLOListElement(doc, id, lower);
		case 'input':
			return new VirtualHTMLInputElement(doc, id, lower);
		case 'button':
			return new VirtualHTMLButtonElement(doc, id, lower);
		case 'fieldset':
			return new VirtualHTMLFieldSetElement(doc, id, lower);
		case 'output':
			return new VirtualHTMLOutputElement(doc, id, lower);
		case 'form':
			return new VirtualHTMLFormElement(doc, id, lower);
		case 'img':
			return new VirtualHTMLImageElement(doc, id, lower);
		case 'script':
			return new VirtualHTMLScriptElement(doc, id, lower);
		case 'link':
			return new VirtualHTMLLinkElement(doc, id, lower);
		case 'meta':
			return new VirtualHTMLMetaElement(doc, id, lower);
		case 'label':
			return new VirtualHTMLLabelElement(doc, id, lower);
		case 'meter':
			return new VirtualHTMLMeterElement(doc, id, lower);
		case 'progress':
			return new VirtualHTMLProgressElement(doc, id, lower);
		case 'style':
			return new VirtualHTMLStyleElement(doc, id, lower);
		case 'template':
			return new VirtualHTMLTemplateElement(doc, id, lower);
		case 'iframe':
			return new VirtualHTMLIFrameElement(doc, id, lower);
		case 'select':
			return new VirtualHTMLSelectElement(doc, id, lower);
		case 'option':
			return new VirtualHTMLOptionElement(doc, id, lower);
		case 'textarea':
			return new VirtualHTMLTextAreaElement(doc, id, lower);
		case 'video':
			return new VirtualHTMLVideoElement(doc, id, lower);
		case 'audio':
			return new VirtualHTMLAudioElement(doc, id, lower);
		case 'table':
			return new VirtualHTMLTableElement(doc, id, lower);
		case 'thead':
		case 'tbody':
		case 'tfoot':
			return new VirtualHTMLTableSectionElement(doc, id, lower);
		case 'tr':
			return new VirtualHTMLTableRowElement(doc, id, lower);
		case 'td':
		case 'th':
			return new VirtualHTMLTableCellElement(doc, id, lower);
		case 'col':
		case 'colgroup':
			return new VirtualHTMLTableColElement(doc, id, lower);
		case 'dialog':
			return new VirtualHTMLDialogElement(doc, id, lower);
		case 'details':
			return new VirtualHTMLDetailsElement(doc, id, lower);
		case 'slot':
			return new VirtualHTMLSlotElement(doc, id, lower);
		default:
			if (SVG_TAGS.has(lower)) {
				return new VirtualSVGElement(doc, id, lower);
			}
			return new VirtualHTMLElement(doc, id, lower);
	}
}
