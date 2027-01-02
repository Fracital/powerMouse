// CDP DOM.* and CSS.* domains backed by a structural VirtualDocumentAdapter.
// Keeps zero hard coupling to src/vdom/ so callers can plug in any virtual
// DOM implementation or test double.

import {
	CDP_ERROR_CODES,
	CDPProtocolError,
	type CDPBridge,
	type CDPDomainModule,
} from '../CDPBridge';

const HAS_OWN = Object.prototype.hasOwnProperty;

function hasOwnKey(obj: Record<string, unknown>): boolean {
	for (const k in obj) {
		if (HAS_OWN.call(obj, k)) return true;
	}
	return false;
}

export interface VirtualNodeAdapter {
	nodeId?: number;
	nodeType: number;
	nodeName: string;
	localName?: string;
	nodeValue?: string | null;
	textContent?: string | null;
	parentNode?: VirtualNodeAdapter | null;
	childNodes?: Iterable<VirtualNodeAdapter> | ArrayLike<VirtualNodeAdapter>;
	attributes?:
		Record<string, string> | Map<string, string> | Iterable<[string, string]>;
	style?: Record<string, string>;
	outerHTML?: string;
	getAttribute?(name: string): string | null | undefined;
	setAttribute?(name: string, value: string): void;
	removeAttribute?(name: string): void;
	remove?(): void;
	removeChild?(child: VirtualNodeAdapter): unknown;
	querySelector?(selector: string): VirtualNodeAdapter | null;
	querySelectorAll?(
		selector: string,
	): Iterable<VirtualNodeAdapter> | ArrayLike<VirtualNodeAdapter>;
}

export interface VirtualCSSRuleAdapter {
	styleSheetId?: string;
	selectorText: string;
	style: Record<string, string>;
	origin?: 'injected' | 'user-agent' | 'inspector' | 'regular';
	media?: string;
}

export interface VirtualStyleSheetAdapter {
	styleSheetId: string;
	sourceURL?: string;
	origin?: 'injected' | 'user-agent' | 'inspector' | 'regular';
	text: string;
	setText?(text: string): void;
	rules?: VirtualCSSRuleAdapter[];
}

export type VirtualDocumentMutationEvent =
	| { type: 'documentUpdated' }
	| {
			type: 'childNodeInserted';
			parentNode: VirtualNodeAdapter;
			previousNode?: VirtualNodeAdapter | null;
			node: VirtualNodeAdapter;
	  }
	| {
			type: 'childNodeRemoved';
			parentNode: VirtualNodeAdapter;
			node: VirtualNodeAdapter;
	  }
	| {
			type: 'attributeModified';
			node: VirtualNodeAdapter;
			name: string;
			value: string;
	  }
	| {
			type: 'attributeRemoved';
			node: VirtualNodeAdapter;
			name: string;
	  };

export interface VirtualDocumentAdapter {
	documentURL?: string;
	baseURL?: string;
	url?: string;
	URL?: string;
	root?: VirtualNodeAdapter;
	documentElement?: VirtualNodeAdapter | null;
	nodeType?: number;
	nodeName?: string;
	childNodes?: Iterable<VirtualNodeAdapter> | ArrayLike<VirtualNodeAdapter>;
	querySelector?(
		selector: string,
		root?: VirtualNodeAdapter,
	): VirtualNodeAdapter | null;
	querySelectorAll?(
		selector: string,
		root?: VirtualNodeAdapter,
	): Iterable<VirtualNodeAdapter> | ArrayLike<VirtualNodeAdapter>;
	getOuterHTML?(node: VirtualNodeAdapter): string;
	setAttributeValue?(
		node: VirtualNodeAdapter,
		name: string,
		value: string,
	): void;
	removeAttribute?(node: VirtualNodeAdapter, name: string): void;
	removeNode?(node: VirtualNodeAdapter): void;
	getComputedStyle?(
		node: VirtualNodeAdapter,
	): Record<string, string> | Array<{ name: string; value: string }>;
	getMatchedRules?(node: VirtualNodeAdapter): VirtualCSSRuleAdapter[];
	getStyleSheets?(): VirtualStyleSheetAdapter[];
	getStyleSheetText?(styleSheetId: string): string | null | undefined;
	setStyleSheetText?(styleSheetId: string, text: string): void;
	subscribe?(
		listener: (event: VirtualDocumentMutationEvent) => void,
	): () => void;
}

export interface CDPNode {
	nodeId: number;
	backendNodeId: number;
	nodeType: number;
	nodeName: string;
	localName: string;
	nodeValue: string;
	childNodeCount?: number;
	children?: CDPNode[];
	attributes?: string[];
	documentURL?: string;
	baseURL?: string;
}

export interface CDPCSSProperty {
	name: string;
	value: string;
	important?: boolean;
	text?: string;
}

export interface CDPCSSStyle {
	styleSheetId?: string;
	cssProperties: CDPCSSProperty[];
	shorthandEntries: Array<{ name: string; value: string }>;
	cssText: string;
}

export interface CDPSourceRange {
	startLine: number;
	startColumn: number;
	endLine: number;
	endColumn: number;
}

export interface CDPStyleDeclarationEdit {
	styleSheetId: string;
	range?: CDPSourceRange;
	text: string;
}

export interface DomCssDomainOptions {
	targetId?: string;
	sessionId?: string;
}

export interface DomCssRegistration {
	dom: CDPDomainModule;
	css: CDPDomainModule;
	notifyMutation: (event: VirtualDocumentMutationEvent) => void;
	dispose: () => void;
}

function copyArrayLike<T>(raw: Iterable<T> | ArrayLike<T>): T[] {
	if ('length' in raw && typeof raw.length === 'number') {
		const len = raw.length;
		const out = new Array<T>(len);
		for (let i = 0; i < len; i++) out[i] = (raw as ArrayLike<T>)[i];
		return out;
	}
	return Array.from(raw);
}

function getChildren(node: VirtualNodeAdapter): VirtualNodeAdapter[] {
	const raw = node.childNodes;
	if (!raw) return [];
	return Array.isArray(raw) ? raw.slice() : copyArrayLike(raw);
}

function getAttributeValue(
	node: VirtualNodeAdapter,
	name: string,
): string | null {
	if (typeof node.getAttribute === 'function') {
		const val = node.getAttribute(name);
		return val === undefined ? null : val;
	}
	const attrs = node.attributes;
	if (!attrs) return null;
	if (attrs instanceof Map) {
		const exact = attrs.get(name);
		if (exact !== undefined) return exact;
		const lower = name.toLowerCase();
		if (lower !== name) {
			const lowerVal = attrs.get(lower);
			if (lowerVal !== undefined) return lowerVal;
		}
		const nameLen = name.length;
		const name0 = nameLen > 0 ? lower.charCodeAt(0) : -1;
		for (const entry of attrs) {
			const k = entry[0];
			if (
				k.length === nameLen &&
				(k === lower ||
					((k.charCodeAt(0) | 32) === name0 && k.toLowerCase() === lower))
			)
				return entry[1];
		}
		return null;
	}
	if (Array.isArray(attrs)) {
		const nameLen = name.length;
		const lower = name.toLowerCase();
		const name0 = nameLen > 0 ? lower.charCodeAt(0) : -1;
		for (let i = 0; i < attrs.length; i++) {
			const entry = attrs[i];
			const k = entry[0];
			if (
				k.length === nameLen &&
				(k === lower ||
					((k.charCodeAt(0) | 32) === name0 && k.toLowerCase() === lower))
			)
				return entry[1];
		}
		return null;
	}
	if (
		typeof (attrs as Iterable<[string, string]>)[Symbol.iterator] === 'function'
	) {
		const nameLen = name.length;
		const lower = name.toLowerCase();
		const name0 = nameLen > 0 ? lower.charCodeAt(0) : -1;
		for (const entry of attrs as Iterable<[string, string]>) {
			const k = entry[0];
			if (
				k.length === nameLen &&
				(k === lower ||
					((k.charCodeAt(0) | 32) === name0 && k.toLowerCase() === lower))
			)
				return entry[1];
		}
		return null;
	}
	const rec = attrs as Record<string, string>;
	if (HAS_OWN.call(rec, name)) return rec[name];
	const lower = name.toLowerCase();
	if (lower !== name && HAS_OWN.call(rec, lower)) return rec[lower];
	const nameLen = name.length;
	const name0 = nameLen > 0 ? lower.charCodeAt(0) : -1;
	for (const k in rec) {
		if (
			HAS_OWN.call(rec, k) &&
			k.length === nameLen &&
			(k.charCodeAt(0) | 32) === name0 &&
			k.toLowerCase() === lower
		) {
			return rec[k];
		}
	}
	return null;
}

function escapeAttr(value: string): string {
	const len = value.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (value.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 34:
				rep = '&quot;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			default:
				continue;
		}
		out += value.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? value : out + value.slice(last);
}

function escapeText(value: string): string {
	const len = value.length;
	let out = '';
	let last = 0;
	for (let i = 0; i < len; i++) {
		let rep: string;
		switch (value.charCodeAt(i)) {
			case 38:
				rep = '&amp;';
				break;
			case 60:
				rep = '&lt;';
				break;
			case 62:
				rep = '&gt;';
				break;
			default:
				continue;
		}
		out += value.slice(last, i) + rep;
		last = i + 1;
	}
	return last === 0 ? value : out + value.slice(last);
}

function serializeNodeHTML(node: VirtualNodeAdapter): string {
	if (typeof node.outerHTML === 'string') {
		return node.outerHTML;
	}
	if (node.nodeType === 3) {
		return escapeText(node.nodeValue ?? node.textContent ?? '');
	}
	if (node.nodeType === 8) {
		return `<!--${node.nodeValue ?? ''}-->`;
	}
	if (node.nodeType === 9 || node.nodeType === 11) {
		const children = getChildren(node);
		let out = '';
		for (let i = 0; i < children.length; i++)
			out += serializeNodeHTML(children[i]);
		return out;
	}
	const tag = (node.localName ?? node.nodeName).toLowerCase();
	const rawAttrs = node.attributes;
	let attrs = '';
	if (rawAttrs) {
		if (Array.isArray(rawAttrs)) {
			for (let i = 0; i < rawAttrs.length; i++) {
				const entry = rawAttrs[i];
				const v = entry[1];
				attrs += ` ${entry[0]}="${escapeAttr(typeof v === 'string' ? v : String(v))}"`;
			}
		} else if (rawAttrs instanceof Map) {
			for (const entry of rawAttrs) {
				const v = entry[1];
				attrs += ` ${entry[0]}="${escapeAttr(typeof v === 'string' ? v : String(v))}"`;
			}
		} else if (
			typeof (rawAttrs as Iterable<[string, string]>)[Symbol.iterator] ===
			'function'
		) {
			for (const entry of rawAttrs as Iterable<[string, string]>) {
				const v = entry[1];
				attrs += ` ${entry[0]}="${escapeAttr(typeof v === 'string' ? v : String(v))}"`;
			}
		} else {
			const rec = rawAttrs as Record<string, string>;
			for (const k in rec) {
				if (!HAS_OWN.call(rec, k)) continue;
				const v = rec[k];
				attrs += ` ${k}="${escapeAttr(typeof v === 'string' ? v : String(v))}"`;
			}
		}
	}
	const children = getChildren(node);
	let childrenHTML = '';
	for (let i = 0; i < children.length; i++) {
		childrenHTML += serializeNodeHTML(children[i]);
	}
	return `<${tag}${attrs}>${childrenHTML}</${tag}>`;
}

function parseDeclarations(cssText: string): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	let start = 0;
	const len = cssText.length;
	while (start <= len) {
		const semi = cssText.indexOf(';', start);
		const end = semi === -1 ? len : semi;
		let a = start;
		while (a < end && cssText.charCodeAt(a) <= 32) a++;
		let b = end;
		while (b > a && cssText.charCodeAt(b - 1) <= 32) b--;
		if (a < b) {
			const colon = cssText.indexOf(':', a);
			if (colon > a && colon < b) {
				let ne = colon;
				while (ne > a && cssText.charCodeAt(ne - 1) <= 32) ne--;
				if (ne > a) {
					let vs = colon + 1;
					while (vs < b && cssText.charCodeAt(vs) <= 32) vs++;
					const name = cssText.slice(a, ne).toLowerCase();
					out[name] = vs < b ? cssText.slice(vs, b) : '';
				}
			}
		}
		if (semi === -1) break;
		start = semi + 1;
	}
	return out;
}

function isCssWs(c: number): boolean {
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

function importantEndIndex(s: string): number {
	let end = s.length;
	while (end > 0 && isCssWs(s.charCodeAt(end - 1))) end--;
	if (end < 10) return -1;
	const start = end - 10;
	if (
		s.charCodeAt(start) !== 33 ||
		(s.charCodeAt(start + 1) | 32) !== 105 ||
		(s.charCodeAt(start + 2) | 32) !== 109 ||
		(s.charCodeAt(start + 3) | 32) !== 112 ||
		(s.charCodeAt(start + 4) | 32) !== 111 ||
		(s.charCodeAt(start + 5) | 32) !== 114 ||
		(s.charCodeAt(start + 6) | 32) !== 116 ||
		(s.charCodeAt(start + 7) | 32) !== 97 ||
		(s.charCodeAt(start + 8) | 32) !== 110 ||
		(s.charCodeAt(start + 9) | 32) !== 116
	)
		return -1;
	let trimEnd = start;
	while (trimEnd > 0 && isCssWs(s.charCodeAt(trimEnd - 1))) trimEnd--;
	return trimEnd;
}

function parseStyleSheetRules(
	styleSheetId: string,
	cssText: string,
	origin: VirtualCSSRuleAdapter['origin'] = 'regular',
): VirtualCSSRuleAdapter[] {
	const rules: VirtualCSSRuleAdapter[] = [];
	let stripped = cssText;
	let open = cssText.indexOf('/*');
	if (open !== -1) {
		let out = '';
		let last = 0;
		while (open !== -1) {
			const close = cssText.indexOf('*/', open + 2);
			if (close === -1) break;
			out += cssText.slice(last, open);
			last = close + 2;
			open = cssText.indexOf('/*', last);
		}
		if (last !== 0) stripped = out + cssText.slice(last);
	}
	const blockRe = /([^{}]+)\{([^{}]*)\}/g;
	let match: RegExpExecArray | null;
	while ((match = blockRe.exec(stripped)) !== null) {
		const selectorText = match[1].trim();
		const body = match[2].trim();
		if (!selectorText || selectorText.startsWith('@')) continue;
		rules.push({
			styleSheetId,
			selectorText,
			style: parseDeclarations(body),
			origin,
		});
	}
	return rules;
}

function matchesSimpleSelector(
	node: VirtualNodeAdapter,
	selector: string,
): boolean {
	if (node.nodeType !== 1) return false;
	let pos = 0;
	const len = selector.length;
	while (pos <= len) {
		const comma = selector.indexOf(',', pos);
		const end = comma === -1 ? len : comma;
		let b = end;
		while (b > pos && selector.charCodeAt(b - 1) <= 32) b--;
		if (b > pos) {
			// Evaluate the rightmost compound selector for fallback matching.
			let a = b;
			while (a > pos && selector.charCodeAt(a - 1) > 32) a--;
			const compound = selector.slice(a, b);
			if (compound === '*') return true;
			if (matchesCompound(node, compound)) return true;
		}
		if (comma === -1) break;
		pos = comma + 1;
	}
	return false;
}

function hasClassToken(classAttr: string, token: string): boolean {
	const tlen = token.length;
	const clen = classAttr.length;
	if (!tlen || clen < tlen) return false;
	let pos = classAttr.indexOf(token);
	while (pos !== -1) {
		const leftOk = pos === 0 || classAttr.charCodeAt(pos - 1) <= 32;
		const end = pos + tlen;
		const rightOk = end === clen || classAttr.charCodeAt(end) <= 32;
		if (leftOk && rightOk) return true;
		pos = classAttr.indexOf(token, pos + 1);
	}
	return false;
}

const COMPOUND_TOKEN_RE =
	/([#.])([a-zA-Z0-9_-]+)|\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;

function compoundTagPrefixEnd(sel: string): number {
	const len = sel.length;
	let i = 0;
	while (i < len) {
		const c = sel.charCodeAt(i);
		if (
			(c >= 97 && c <= 122) ||
			(c >= 65 && c <= 90) ||
			(c >= 48 && c <= 57) ||
			c === 95 ||
			c === 45
		)
			i++;
		else break;
	}
	return i;
}

function matchesCompound(node: VirtualNodeAdapter, compound: string): boolean {
	let rest = compound;
	const tagLen = compoundTagPrefixEnd(rest);
	if (tagLen > 0) {
		const rawExpected = rest.slice(0, tagLen);
		const rawActual = node.localName ?? node.nodeName;
		if (rawActual.length !== tagLen) return false;
		if (
			rawActual !== rawExpected &&
			rawActual.toLowerCase() !== rawExpected.toLowerCase()
		) {
			return false;
		}
		rest = rest.slice(tagLen);
	}
	if (!rest) return tagLen > 0;
	COMPOUND_TOKEN_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	let matchedAny = tagLen > 0;
	while ((match = COMPOUND_TOKEN_RE.exec(rest)) !== null) {
		matchedAny = true;
		if (match[1] === '#') {
			if (getAttributeValue(node, 'id') !== match[2]) return false;
		} else if (match[1] === '.') {
			const cls = getAttributeValue(node, 'class') ?? '';
			if (!hasClassToken(cls, match[2])) return false;
		} else if (match[3]) {
			const attrVal = getAttributeValue(node, match[3].trim());
			if (attrVal === null) return false;
			const expected = match[4] ?? match[5] ?? match[6];
			if (expected !== undefined && attrVal !== expected) return false;
		}
	}
	return matchedAny;
}

function toCDPStyle(
	styleMap: Record<string, string>,
	styleSheetId?: string,
): CDPCSSStyle {
	const cssProperties: CDPCSSProperty[] = [];
	let cssText = '';
	for (const name in styleMap) {
		if (!Object.prototype.hasOwnProperty.call(styleMap, name)) continue;
		const rawVal = styleMap[name];
		const impEnd = rawVal.includes('!') ? importantEndIndex(rawVal) : -1;
		const important = impEnd !== -1;
		const value = important ? rawVal.slice(0, impEnd).trim() : rawVal.trim();
		const text = important
			? `${name}: ${value} !important;`
			: `${name}: ${value};`;
		cssProperties.push(
			important
				? { name, value, important: true, text }
				: { name, value, text },
		);
		cssText = cssText ? `${cssText} ${text}` : text;
	}
	return styleSheetId !== undefined
		? { styleSheetId, cssProperties, shorthandEntries: [], cssText }
		: { cssProperties, shorthandEntries: [], cssText };
}

function applyTextRangeEdit(
	source: string,
	range: CDPSourceRange | undefined,
	replacement: string,
): string {
	if (!range) return replacement;
	const srcLen = source.length;
	const targetStartLine = Math.max(0, range.startLine);
	const targetEndLine = Math.max(0, range.endLine);

	let curLine = 0;
	let curStart = 0;
	let curEnd = source.indexOf('\n');
	if (curEnd === -1) curEnd = srcLen;

	while (curLine < targetStartLine && curEnd < srcLen) {
		curStart = curEnd + 1;
		curLine++;
		const nextNl = source.indexOf('\n', curStart);
		curEnd = nextNl === -1 ? srcLen : nextNl;
	}
	const startOffset =
		curStart + Math.max(0, Math.min(range.startColumn, curEnd - curStart));

	if (targetEndLine < curLine) {
		let endLine = 0;
		let eStart = 0;
		let eEnd = source.indexOf('\n');
		if (eEnd === -1) eEnd = srcLen;
		while (endLine < targetEndLine && eEnd < srcLen) {
			eStart = eEnd + 1;
			endLine++;
			const nextNl = source.indexOf('\n', eStart);
			eEnd = nextNl === -1 ? srcLen : nextNl;
		}
		const endOffset =
			eStart + Math.max(0, Math.min(range.endColumn, eEnd - eStart));
		if (endOffset < startOffset) {
			return (
				source.slice(0, startOffset) + replacement + source.slice(startOffset)
			);
		}
		return source.slice(0, startOffset) + replacement + source.slice(endOffset);
	}

	while (curLine < targetEndLine && curEnd < srcLen) {
		curStart = curEnd + 1;
		curLine++;
		const nextNl = source.indexOf('\n', curStart);
		curEnd = nextNl === -1 ? srcLen : nextNl;
	}
	const endOffset =
		curStart + Math.max(0, Math.min(range.endColumn, curEnd - curStart));

	if (endOffset < startOffset) {
		return (
			source.slice(0, startOffset) + replacement + source.slice(startOffset)
		);
	}
	return source.slice(0, startOffset) + replacement + source.slice(endOffset);
}

function fallbackQueryAll(
	root: VirtualNodeAdapter,
	selector: string,
): VirtualNodeAdapter[] {
	const matches: VirtualNodeAdapter[] = [];
	const walk = (node: VirtualNodeAdapter) => {
		for (const child of getChildren(node)) {
			if (matchesSimpleSelector(child, selector)) {
				matches.push(child);
			}
			walk(child);
		}
	};
	walk(root);
	return matches;
}

export function registerDomCssDomains(
	bridge: CDPBridge,
	doc: VirtualDocumentAdapter,
	options: DomCssDomainOptions = {},
): DomCssRegistration {
	let domEnabled = false;
	let cssEnabled = false;
	let disposed = false;
	let nextNodeId = 1;

	const nodeToId = new WeakMap<VirtualNodeAdapter, number>();
	const idToNode = new Map<number, VirtualNodeAdapter>();
	const sheetTextOverrides = new Map<string, string>();

	const getRootNode = (): VirtualNodeAdapter => {
		if (doc.root) return doc.root;
		if (typeof doc.nodeType === 'number' && typeof doc.nodeName === 'string') {
			return doc as VirtualNodeAdapter;
		}
		if (doc.documentElement) {
			return {
				nodeId: 1,
				nodeType: 9,
				nodeName: '#document',
				childNodes: [doc.documentElement],
			};
		}
		return {
			nodeId: 1,
			nodeType: 9,
			nodeName: '#document',
			childNodes: [],
		};
	};

	const ensureNodeId = (node: VirtualNodeAdapter): number => {
		const existing = nodeToId.get(node);
		if (existing !== undefined) {
			idToNode.set(existing, node);
			return existing;
		}
		let assigned =
			typeof node.nodeId === 'number' &&
			node.nodeId > 0 &&
			!idToNode.has(node.nodeId)
				? node.nodeId
				: nextNodeId++;
		while (idToNode.has(assigned)) {
			assigned = nextNodeId++;
		}
		if (assigned >= nextNodeId) {
			nextNodeId = assigned + 1;
		}
		nodeToId.set(node, assigned);
		idToNode.set(assigned, node);
		return assigned;
	};

	const getNodeById = (nodeId: unknown): VirtualNodeAdapter => {
		if (typeof nodeId !== 'number' || !Number.isInteger(nodeId)) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				'nodeId must be an integer',
			);
		}
		const node = idToNode.get(nodeId);
		if (!node) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`Node not found for nodeId: ${nodeId}`,
			);
		}
		return node;
	};

	const serializeCDPNode = (
		node: VirtualNodeAdapter,
		depth: number,
	): CDPNode => {
		const nodeId = ensureNodeId(node);
		const children = getChildren(node);
		const rawAttrs = node.attributes;
		let flatAttrs: string[];
		if (!rawAttrs) {
			flatAttrs = [];
		} else if (Array.isArray(rawAttrs)) {
			flatAttrs = new Array(rawAttrs.length * 2);
			for (let i = 0; i < rawAttrs.length; i++) {
				const entry = rawAttrs[i];
				const v = entry[1];
				const base = i * 2;
				flatAttrs[base] = entry[0];
				flatAttrs[base + 1] = typeof v === 'string' ? v : String(v);
			}
		} else if (rawAttrs instanceof Map) {
			flatAttrs = new Array(rawAttrs.size * 2);
			let idx = 0;
			for (const entry of rawAttrs) {
				const v = entry[1];
				flatAttrs[idx++] = entry[0];
				flatAttrs[idx++] = typeof v === 'string' ? v : String(v);
			}
		} else if (
			typeof (rawAttrs as Iterable<[string, string]>)[Symbol.iterator] ===
			'function'
		) {
			flatAttrs = [];
			for (const entry of rawAttrs as Iterable<[string, string]>) {
				const v = entry[1];
				flatAttrs.push(entry[0], typeof v === 'string' ? v : String(v));
			}
		} else {
			const rec = rawAttrs as Record<string, string>;
			flatAttrs = [];
			for (const k in rec) {
				if (!HAS_OWN.call(rec, k)) continue;
				const v = rec[k];
				flatAttrs.push(k, typeof v === 'string' ? v : String(v));
			}
		}
		const out: CDPNode = {
			nodeId,
			backendNodeId: nodeId,
			nodeType: node.nodeType,
			nodeName: node.nodeName,
			localName:
				node.localName ??
				(node.nodeType === 1 ? node.nodeName.toLowerCase() : ''),
			nodeValue: node.nodeValue ?? '',
		};
		if (node.nodeType === 1 && flatAttrs.length > 0) {
			out.attributes = flatAttrs;
		}
		if (node.nodeType === 9) {
			const docUrl = doc.documentURL ?? doc.url ?? doc.URL ?? 'about:blank';
			out.documentURL = docUrl;
			out.baseURL = doc.baseURL ?? docUrl;
		}
		if (children.length > 0 || node.nodeType === 9 || node.nodeType === 1) {
			out.childNodeCount = children.length;
		}
		if (depth !== 0 && children.length > 0) {
			const nextDepth = depth < 0 ? -1 : depth - 1;
			out.children = children.map((child) =>
				serializeCDPNode(child, nextDepth),
			);
		}
		return out;
	};

	const getStyleSheets = (): VirtualStyleSheetAdapter[] => {
		return doc.getStyleSheets ? doc.getStyleSheets() : [];
	};

	const getSheetText = (styleSheetId: string): string => {
		if (sheetTextOverrides.has(styleSheetId)) {
			return sheetTextOverrides.get(styleSheetId)!;
		}
		if (doc.getStyleSheetText) {
			const direct = doc.getStyleSheetText(styleSheetId);
			if (typeof direct === 'string') return direct;
		}
		const found = getStyleSheets().find((s) => s.styleSheetId === styleSheetId);
		if (!found) {
			throw new CDPProtocolError(
				CDP_ERROR_CODES.INVALID_PARAMS,
				`StyleSheet not found: ${styleSheetId}`,
			);
		}
		return found.text;
	};

	const getInlineStyleMap = (
		node: VirtualNodeAdapter,
	): Record<string, string> => {
		const inlineAttr = getAttributeValue(node, 'style');
		const out: Record<string, string> = inlineAttr
			? parseDeclarations(inlineAttr)
			: {};
		if (node.style && typeof node.style === 'object') {
			const maybeCssText = (node.style as { cssText?: unknown }).cssText;
			if (typeof maybeCssText === 'string' && maybeCssText.length > 0) {
				Object.assign(out, parseDeclarations(maybeCssText));
			} else {
				const styleObj = node.style as Record<string, unknown>;
				for (const k in styleObj) {
					if (!Object.prototype.hasOwnProperty.call(styleObj, k)) continue;
					const v = styleObj[k];
					if (typeof v === 'string') {
						out[k] = v;
					}
				}
			}
		}
		return out;
	};

	const getMatchedRulesForNode = (
		node: VirtualNodeAdapter,
	): VirtualCSSRuleAdapter[] => {
		if (doc.getMatchedRules) {
			return doc.getMatchedRules(node);
		}
		const matched: VirtualCSSRuleAdapter[] = [];
		for (const sheet of getStyleSheets()) {
			const text = sheetTextOverrides.get(sheet.styleSheetId) ?? sheet.text;
			const rules =
				sheet.rules && !sheetTextOverrides.has(sheet.styleSheetId)
					? sheet.rules
					: parseStyleSheetRules(
							sheet.styleSheetId,
							text,
							sheet.origin ?? 'regular',
						);
			for (const rule of rules) {
				if (matchesSimpleSelector(node, rule.selectorText)) {
					matched.push({
						...rule,
						styleSheetId: rule.styleSheetId ?? sheet.styleSheetId,
					});
				}
			}
		}
		return matched;
	};

	const emitDomEvent = (
		method: string,
		params: Record<string, unknown>,
		sessionId?: string,
	) => {
		if (disposed || !domEnabled) return;
		bridge.emitEvent(method, params, sessionId ?? options.sessionId);
	};

	const notifyMutation = (event: VirtualDocumentMutationEvent): void => {
		if (disposed) return;
		switch (event.type) {
			case 'documentUpdated':
				emitDomEvent('DOM.documentUpdated', {});
				break;
			case 'childNodeInserted': {
				const parentNodeId = ensureNodeId(event.parentNode);
				const previousNodeId = event.previousNode
					? ensureNodeId(event.previousNode)
					: 0;
				const serialized = serializeCDPNode(event.node, 1);
				emitDomEvent('DOM.childNodeInserted', {
					parentNodeId,
					previousNodeId,
					node: serialized,
				});
				break;
			}
			case 'childNodeRemoved': {
				const parentNodeId = ensureNodeId(event.parentNode);
				const nodeId = ensureNodeId(event.node);
				idToNode.delete(nodeId);
				emitDomEvent('DOM.childNodeRemoved', {
					parentNodeId,
					nodeId,
				});
				break;
			}
			case 'attributeModified': {
				const nodeId = ensureNodeId(event.node);
				emitDomEvent('DOM.attributeModified', {
					nodeId,
					name: event.name,
					value: event.value,
				});
				break;
			}
			case 'attributeRemoved': {
				const nodeId = ensureNodeId(event.node);
				emitDomEvent('DOM.attributeRemoved', {
					nodeId,
					name: event.name,
				});
				break;
			}
		}
	};

	const unsubscribeDoc = doc.subscribe
		? doc.subscribe((event) => {
				notifyMutation(event);
			})
		: undefined;

	const dom: CDPDomainModule = {
		name: 'DOM',
		methods: {
			enable: () => {
				domEnabled = true;
				return {};
			},
			disable: () => {
				domEnabled = false;
				return {};
			},
			getDocument: (params) => {
				const depth = typeof params.depth === 'number' ? params.depth : -1;
				const root = getRootNode();
				return {
					root: serializeCDPNode(root, depth),
				};
			},
			querySelector: (params) => {
				const node = getNodeById(params.nodeId);
				const selector = params.selector;
				if (typeof selector !== 'string' || !selector) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'DOM.querySelector requires a non-empty selector string',
					);
				}
				let found: VirtualNodeAdapter | null;
				if (typeof node.querySelector === 'function') {
					found = node.querySelector(selector);
				} else if (typeof doc.querySelector === 'function') {
					found = doc.querySelector(selector, node);
				} else {
					found = fallbackQueryAll(node, selector)[0] ?? null;
				}
				return {
					nodeId: found ? ensureNodeId(found) : 0,
				};
			},
			querySelectorAll: (params) => {
				const node = getNodeById(params.nodeId);
				const selector = params.selector;
				if (typeof selector !== 'string' || !selector) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'DOM.querySelectorAll requires a non-empty selector string',
					);
				}
				let matches: VirtualNodeAdapter[];
				if (typeof node.querySelectorAll === 'function') {
					const raw = node.querySelectorAll(selector);
					matches = Array.isArray(raw) ? raw.slice() : copyArrayLike(raw);
				} else if (typeof doc.querySelectorAll === 'function') {
					const raw = doc.querySelectorAll(selector, node);
					matches = Array.isArray(raw) ? raw.slice() : copyArrayLike(raw);
				} else {
					matches = fallbackQueryAll(node, selector);
				}
				return {
					nodeIds: matches.map((m) => ensureNodeId(m)),
				};
			},
			getOuterHTML: (params) => {
				const node = getNodeById(params.nodeId);
				const outerHTML = doc.getOuterHTML
					? doc.getOuterHTML(node)
					: serializeNodeHTML(node);
				return { outerHTML };
			},
			setAttributeValue: (params, ctx) => {
				const node = getNodeById(params.nodeId);
				const name = params.name;
				const value = params.value;
				if (typeof name !== 'string' || !name) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'DOM.setAttributeValue requires a string name',
					);
				}
				if (typeof value !== 'string') {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'DOM.setAttributeValue requires a string value',
					);
				}
				if (doc.setAttributeValue) {
					doc.setAttributeValue(node, name, value);
				} else if (typeof node.setAttribute === 'function') {
					node.setAttribute(name, value);
				} else if (
					node.attributes &&
					!(node.attributes instanceof Map) &&
					typeof (node.attributes as Iterable<unknown>)[Symbol.iterator] !==
						'function'
				) {
					(node.attributes as Record<string, string>)[name] = value;
				} else if (node.attributes instanceof Map) {
					node.attributes.set(name, value);
				} else {
					node.attributes = { [name]: value };
				}
				if (!doc.subscribe) {
					emitDomEvent(
						'DOM.attributeModified',
						{ nodeId: ensureNodeId(node), name, value },
						ctx.sessionId,
					);
				}
				return {};
			},
			removeAttribute: (params, ctx) => {
				const node = getNodeById(params.nodeId);
				const name = params.name;
				if (typeof name !== 'string' || !name) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'DOM.removeAttribute requires a string name',
					);
				}
				if (doc.removeAttribute) {
					doc.removeAttribute(node, name);
				} else if (typeof node.removeAttribute === 'function') {
					node.removeAttribute(name);
				} else if (node.attributes instanceof Map) {
					node.attributes.delete(name);
				} else if (
					node.attributes &&
					typeof (node.attributes as Iterable<unknown>)[Symbol.iterator] !==
						'function'
				) {
					delete (node.attributes as Record<string, string>)[name];
				}
				if (!doc.subscribe) {
					emitDomEvent(
						'DOM.attributeRemoved',
						{ nodeId: ensureNodeId(node), name },
						ctx.sessionId,
					);
				}
				return {};
			},
			removeNode: (params, ctx) => {
				const node = getNodeById(params.nodeId);
				const nodeId = ensureNodeId(node);
				const parent = node.parentNode ?? null;
				if (doc.removeNode) {
					doc.removeNode(node);
				} else if (typeof node.remove === 'function') {
					node.remove();
				} else if (parent && typeof parent.removeChild === 'function') {
					parent.removeChild(node);
				} else if (parent && Array.isArray(parent.childNodes)) {
					const idx = parent.childNodes.indexOf(node);
					if (idx >= 0) {
						parent.childNodes.splice(idx, 1);
					}
					node.parentNode = null;
				}
				idToNode.delete(nodeId);
				if (!doc.subscribe && parent) {
					emitDomEvent(
						'DOM.childNodeRemoved',
						{
							parentNodeId: ensureNodeId(parent),
							nodeId,
						},
						ctx.sessionId,
					);
				}
				return {};
			},
		},
	};

	const css: CDPDomainModule = {
		name: 'CSS',
		methods: {
			enable: (_params, ctx) => {
				cssEnabled = true;
				for (const sheet of getStyleSheets()) {
					bridge.emitEvent(
						'CSS.styleSheetAdded',
						{
							header: {
								styleSheetId: sheet.styleSheetId,
								sourceURL: sheet.sourceURL ?? '',
								origin: sheet.origin ?? 'regular',
							},
						},
						ctx.sessionId ?? options.sessionId,
					);
				}
				return {};
			},
			disable: () => {
				cssEnabled = false;
				return {};
			},
			getMatchedStylesForNode: (params) => {
				const node = getNodeById(params.nodeId);
				const parseSelectorList = (text: string): Array<{ text: string }> => {
					let comma = text.indexOf(',');
					if (comma === -1) {
						const t = text.trim();
						return t.length > 0 ? [{ text: t }] : [];
					}
					const out: Array<{ text: string }> = [];
					let start = 0;
					for (;;) {
						const part = (
							comma === -1 ? text.slice(start) : text.slice(start, comma)
						).trim();
						if (part.length > 0) out.push({ text: part });
						if (comma === -1) break;
						start = comma + 1;
						comma = text.indexOf(',', start);
					}
					return out;
				};
				const inlineStyle = toCDPStyle(getInlineStyleMap(node));
				const matchedRules = getMatchedRulesForNode(node);
				const matchedCSSRules = matchedRules.map((rule) => ({
					rule: {
						styleSheetId: rule.styleSheetId,
						selectorList: {
							selectors: parseSelectorList(rule.selectorText),
							text: rule.selectorText,
						},
						origin: rule.origin ?? 'regular',
						style: toCDPStyle(rule.style, rule.styleSheetId),
					},
					matchingSelectors: [0],
				}));

				const inherited: Array<{
					inlineStyle?: CDPCSSStyle;
					matchedCSSRules: typeof matchedCSSRules;
				}> = [];
				let ancestor = node.parentNode ?? null;
				while (ancestor && ancestor.nodeType === 1) {
					const ancInline = getInlineStyleMap(ancestor);
					const ancMatched = getMatchedRulesForNode(ancestor).map((rule) => ({
						rule: {
							styleSheetId: rule.styleSheetId,
							selectorList: {
								selectors: parseSelectorList(rule.selectorText),
								text: rule.selectorText,
							},
							origin: rule.origin ?? 'regular',
							style: toCDPStyle(rule.style, rule.styleSheetId),
						},
						matchingSelectors: [0],
					}));
					const hasAncInline = hasOwnKey(ancInline);
					if (hasAncInline || ancMatched.length > 0) {
						inherited.push(
							hasAncInline
								? {
										inlineStyle: toCDPStyle(ancInline),
										matchedCSSRules: ancMatched,
									}
								: { matchedCSSRules: ancMatched },
						);
					}
					ancestor = ancestor.parentNode ?? null;
				}

				return {
					inlineStyle,
					matchedCSSRules,
					inherited,
				};
			},
			getComputedStyleForNode: (params) => {
				const node = getNodeById(params.nodeId);
				if (doc.getComputedStyle) {
					const raw = doc.getComputedStyle(node);
					let computedStyle: { name: string; value: string }[];
					if (Array.isArray(raw)) {
						computedStyle = raw;
					} else {
						computedStyle = [];
						const hasOwn = Object.prototype.hasOwnProperty;
						for (const name in raw) {
							if (hasOwn.call(raw, name)) {
								computedStyle.push({ name, value: raw[name] });
							}
						}
					}
					return { computedStyle };
				}
				const merged: Record<string, string> = Object.create(null);
				const hasOwn = Object.prototype.hasOwnProperty;
				const matched = getMatchedRulesForNode(node);
				for (let i = 0; i < matched.length; i++) {
					const style = matched[i].style;
					for (const k in style) {
						if (hasOwn.call(style, k)) merged[k] = style[k];
					}
				}
				const inline = getInlineStyleMap(node);
				for (const k in inline) {
					if (hasOwn.call(inline, k)) merged[k] = inline[k];
				}
				const computedStyle: { name: string; value: string }[] = [];
				for (const name in merged) {
					computedStyle.push({ name, value: merged[name] });
				}
				return { computedStyle };
			},
			getStyleSheetText: (params) => {
				const styleSheetId = params.styleSheetId;
				if (typeof styleSheetId !== 'string' || !styleSheetId) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'CSS.getStyleSheetText requires a string styleSheetId',
					);
				}
				return {
					text: getSheetText(styleSheetId),
				};
			},
			setStyleTexts: (params, ctx) => {
				const edits = params.edits;
				if (!Array.isArray(edits)) {
					throw new CDPProtocolError(
						CDP_ERROR_CODES.INVALID_PARAMS,
						'CSS.setStyleTexts requires an edits array',
					);
				}
				const styles: CDPCSSStyle[] = [];
				for (const rawEdit of edits) {
					const edit = rawEdit as CDPStyleDeclarationEdit;
					if (!edit || typeof edit.styleSheetId !== 'string') {
						throw new CDPProtocolError(
							CDP_ERROR_CODES.INVALID_PARAMS,
							'Each CSS edit requires a styleSheetId',
						);
					}
					const currentText = getSheetText(edit.styleSheetId);
					const updatedText = applyTextRangeEdit(
						currentText,
						edit.range,
						String(edit.text ?? ''),
					);
					sheetTextOverrides.set(edit.styleSheetId, updatedText);
					if (doc.setStyleSheetText) {
						doc.setStyleSheetText(edit.styleSheetId, updatedText);
					} else {
						const sheet = getStyleSheets().find(
							(s) => s.styleSheetId === edit.styleSheetId,
						);
						if (sheet) {
							if (typeof sheet.setText === 'function') {
								sheet.setText(updatedText);
							} else {
								sheet.text = updatedText;
							}
						}
					}
					if (cssEnabled && !disposed) {
						bridge.emitEvent(
							'CSS.styleSheetChanged',
							{ styleSheetId: edit.styleSheetId },
							ctx.sessionId ?? options.sessionId,
						);
					}
					styles.push(
						toCDPStyle(parseDeclarations(edit.text ?? ''), edit.styleSheetId),
					);
				}
				return { styles };
			},
		},
	};

	const unregs: Array<() => void> = [];
	const dispose = () => {
		if (disposed) return;
		disposed = true;
		domEnabled = false;
		cssEnabled = false;
		unsubscribeDoc?.();
		idToNode.clear();
		sheetTextOverrides.clear();
		for (const u of unregs.splice(0)) u();
	};
	dom.dispose = dispose;
	css.dispose = dispose;

	unregs.push(bridge.registerDomain('DOM', dom, options.targetId));
	unregs.push(bridge.registerDomain('CSS', css, options.targetId));

	return { dom, css, notifyMutation, dispose };
}
